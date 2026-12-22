import { parse, stringify } from "superjson";
import {
  type Account,
  type Address,
  type Chain,
  ExecutionRevertedError,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type HttpTransport,
  hashTypedData,
  type WalletClient,
  zeroAddress,
} from "viem";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ChainModel,
  DAI,
  FAR_USDC,
  farOf,
  isFar,
  MESSENGER,
  type Mined,
  type Move,
  ROUTER,
  ROUTER_ABI,
  realOf,
  signatureFor,
  type Tx,
  USDC,
} from "../../test/chain-model";
import { makeToken } from "../../test/test-helpers";
import type {
  ConsolidationState,
  FoundSend,
  SafeStepExecution,
  SendAttempt,
  StepResult,
  TransactionError,
  TransactionStep,
} from "./types";

// Sequences through the real executor, fixed ones for each known case and then random ones, against a small model of the chain, the wallet, the Safe and its service
// (test/chain-model.ts). At the end everything that can still land does, in the worst order. The rules below look only
// at what the model executed. Many more sequences: SEEDS=20000 bun run test:unit --run <this file>. One of them again,
// with what happened: SEED=123.
vi.mock("./delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delora")>()),
  executeDeloraSwap: vi.fn(),
  getSwapQuote: vi.fn(),
  buildDeloraCalls: vi.fn(),
  simulateSwapDelivery: vi.fn(),
  simulateCallLogs: vi.fn(),
}));
vi.mock("./routing", () => ({ getOwnQuote: vi.fn(), buildRouteCalls: vi.fn(), simulateRouteDelivery: vi.fn() }));
vi.mock("./cctp");
vi.mock("./gas-refuel");
vi.mock("./gas-estimation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gas-estimation")>()),
  fetchMaxFeePerGas: vi.fn(async () => 1n),
  fetchFastFees: vi.fn(async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, minViableFeePerGas: 1n })),
}));
vi.mock("./api/safe-transaction-service", () => ({
  getPendingSafeTxs: vi.fn(),
  getSafeTx: vi.fn(),
  proposeSafeTx: vi.fn(),
}));
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(),
  getTransactionCount: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(),
  retryOnRateLimit: vi.fn(<T>(fn: () => Promise<T>) => fn()),
}));
vi.mock("./gas", () => ({ getNativeBalance: vi.fn(async () => 2n ** 128n) }));
vi.mock("./sleep", () => ({ sleep: vi.fn() }));

import { estimateGas, getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { answerOf, withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { getPendingSafeTxs, getSafeTx, proposeSafeTx } from "./api/safe-transaction-service";
import { executeCCTPBurn } from "./cctp";
import {
  clearConsolidationRecords,
  forgetUnsavedConsolidations,
  getSnapshot,
  leaveRecordsTab,
  removeConsolidationRecord,
  saveConsolidationRecord,
  storedRecord,
} from "./consolidation-store";
import { buildDeloraCalls, deriveSwapOutputAmount, executeDeloraSwap, getSwapQuote, simulateCallLogs } from "./delora";
import { importOldSends, isSameToken, pruneOldSends, removeRuns } from "./earlier-sends";
import { answerTo, createTransactionError, isQuestion, WouldCancelError } from "./errors";
import { executeConsolidationPlan, provenUnpaid } from "./execution";
import { getGasRefuelQuote } from "./gas-refuel";
import { toHistoryEntry } from "./history-entry";
import type { GoOnAnyway } from "./open-sends";
import {
  acceptIncomplete,
  allSends,
  forgetUnsavedSends,
  isIncomplete,
  isPosted,
  leaveTab,
  noteHeard,
  noteOwnNonces,
  type OpenSend,
  observe,
  openSends,
  retireSends,
  stateOf,
  usesOwnNonces,
} from "./open-sends";
import { paymentMayBeOut, paymentPause, withAlreadyPaid, withKeptMoney, withSendAgain } from "./payment-topup";
import { getPublicClient } from "./public-client";
import { runOutcome } from "./run-outcome";
import { mayBePosted } from "./safe";
import { safeExecutionHooks } from "./send-fate";
import { claimGate } from "./send-gate";
import { spendPermission } from "./send-permission";
import { settleProposal } from "./settle-proposal";
import { sleep } from "./sleep";

const finishedSends = () => allSends().filter((send) => stateOf(send) === "done");
/** Takes what is finished out of the stored memory, as an earlier version left it. */
function forgetFinished(): void {
  const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
  const sends = stored.sends.filter(({ doneBy, isBeside }: OpenSend) => !doneBy || isBeside);
  localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends, imported: [] }));
}

const YOU = "0x1234567890123456789012345678901234567890" as Address;
// Its signature comes before yours: a Safe only looks at as many as it needs, from the lowest address up.
const SECOND = "0x0222222222222222222222222222222222222222" as Address;
const OTHER = "0x3333333333333333333333333333333333333333" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;
const SAFE = "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa" as Address;
const RECEIVER = "0x6666666666666666666666666666666666666666" as Address;
const CHAIN = 1;
/** Base. */
const FAR_CHAIN = 8453;
/** The wallet app that the person uses, unless a test says otherwise. */
/** Where the page has another answer than Retry. */
const QUESTIONS = new Set(["EARLIER_SEND_OPEN", "WOULD_CANCEL_EARLIER", "EARLIER_SENDS_UNREADABLE"]);
/** These too, about what the step sent itself. */
const OWN_QUESTIONS = new Set(["SEND_UNCERTAIN", "NONCE_IGNORED"]);

/** The same numbers for the same seed (mulberry32). */
function randomFrom(seed: number) {
  let a = seed * 0x9e3779b9;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (part: number) => next() < part,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
    below: (n: number) => Math.floor(next() * n),
  };
}

type Kind =
  | "safe-swap"
  | "safe-batch"
  | "safe-two"
  | "safe-pay"
  | "safe-bridge"
  | "swap"
  | "two-swaps"
  | "multi"
  | "gas"
  | "pay"
  | "far-pay"
  | "bridge"
  | "smart-swap"
  | "smart-multi"
  | "smart-gas"
  | "smart-pay"
  | "smart-far-pay"
  | "smart-bridge";
const SAFE_KINDS: Kind[] = ["safe-swap", "safe-batch", "safe-two", "safe-pay"];
const WALLET_KINDS: Kind[] = ["swap", "two-swaps", "multi", "gas", "pay"];
const SMART_KINDS: Kind[] = ["smart-swap", "smart-multi", "smart-gas", "smart-pay"];
/** Only in the mixed stories: they would change what the numbers of the others stand for. `far` is on a second network. */
const MORE_KINDS = {
  safe: ["safe-bridge"] as Kind[],
  wallet: ["far-pay", "bridge"] as Kind[],
  smart: ["smart-far-pay", "smart-bridge"] as Kind[],
};
/** `multi` is one step that swaps two tokens, and `gas` one that pays for gas on two networks. */
const countOf = (kind: Kind) => (/batch|two|multi|gas/.test(kind) ? 2 : 1);
/** A step for several wishes is called "w1+2". */
const idOf = (wishes: number[]) => `w${wishes.join("+")}`;
const wishesOfStep = ({ id }: { id: string }) => id.slice(1).split("+").map(Number);
const isLeft = ({ status }: TransactionStep) => status !== "success" && status !== "skipped";
/** Where the gas for a wish goes, so that both have their own network. */
const GAS_CHAINS = [10, 137];

/** Records of runs as a version without the list saved them. */
const NEW_FIELDS = new Set(["minedIn", "isListed", "alsoSent"]);
const asBefore = (runs: string) =>
  JSON.stringify(JSON.parse(runs, (key, value) => (NEW_FIELDS.has(key) ? undefined : value)));

/** What a question is about. That something else went through as well is a new one. */
const reasonOf = (error: { details?: unknown; landed?: FoundSend[] } | undefined) =>
  [(error?.details as Error | undefined)?.message, ...(error?.landed ?? []).map(({ hash }) => hash.slice(0, 8))].join(
    " ",
  );

/** Whether the stored list is damaged, or says that it was. */
const isDamagedText = (raw: string): boolean => {
  try {
    const value = JSON.parse(raw);
    return !Array.isArray(value.sends) || value.isIncomplete === true;
  } catch {
    return true;
  }
};

/** How much fits in the browser's storage. */
let room = Number.POSITIVE_INFINITY;
/** What doesn't fit, where a test has to choose. */
let isTooMuch: ((key: string, value: string) => boolean) | undefined;
const used = () => Object.entries({ ...localStorage }).reduce((sum, [, value]) => sum + String(value).length, 0);
const setItem = Storage.prototype.setItem;
vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
  const isFull = used() - (this.getItem(key)?.length ?? 0) + value.length > room;
  if (isFull || isTooMuch?.(key, value)) throw new DOMException("full", "QuotaExceededError");
  setItem.call(this, key, value);
});

/** Only a question with this text makes "Continue anyway" a yes to both. A replacement says the opposite. */
const SAYS_BOTH: Record<string, RegExp> = {
  EARLIER_SEND_OPEN: /both can go through|all of them can go through|to send a second payment/,
  EARLIER_SENDS_UNREADABLE: /one we don't know of may still go through/,
  WOULD_CANCEL_EARLIER: /this transaction takes its place, and the earlier one won't go through/,
  SEND_UNCERTAIN: /^We can't tell if this was sent|^Your transaction is still waiting.*both can go through/,
  NONCE_IGNORED: /both can go through/,
  EARLIER_SEND_LANDED: /went through after all|already arrived.*paid a second time/,
};

/** What the wallet and the service do with a request. In the random sequences that is up to chance. */
interface Will {
  rejects: boolean;
  /** The tab closes while the wallet is asked: with `neverSends` before it sent anything, otherwise after. */
  closes: boolean;
  neverSends: boolean;
  isVisible: boolean;
  mines: boolean;
  /** The wallet sends it through two nodes: one mines it at once, and the answer is that of the other, which is late. */
  answersLate: boolean;
  /** Something of the person's own is mined at its nonce first. One node still has ours, and the other refuses it. */
  losesNonce: boolean;
  /** The refusal doesn't say which nonce the transaction had. */
  hidesNonce: boolean;
  refuses: boolean;
  /** It is mined, and does nothing. When that block is undone it can go through after all. */
  fails: boolean;
  /** The wallet gives an error that doesn't say whether it sent anything. It didn't. */
  breaks: boolean;
}
/** A fixed sequence: everything goes well, except for what `will` says. */
interface Script {
  kinds: Kind[];
  threshold?: number;
  ignoresNonce?: boolean;
  /** A normal wallet's swap starts with an approval. */
  approves?: boolean;
  /** The smart wallet sends calls one by one. */
  isLoose?: boolean;
  /** The app showed before that it uses the nonce we ask for. True unless it chooses its own. */
  will: Partial<Will>;
}

/** Something that the app asked a wallet or the service for. */
interface Issued {
  run: string;
  wishes: number[];
  hash: Hex;
  /** Its place in what the app remembers. */
  sendId?: string;
  isAnswered?: boolean;
}

class Story {
  readonly log: string[] = [];
  readonly random: ReturnType<typeof randomFrom>;
  readonly chain: ChainModel;
  readonly kinds: Kind[];
  readonly runs = new Map<string, ConsolidationState>();
  /** What the person wants, once each: a swap or a payment. With the token that pays for it. */
  readonly tokens = new Map<number, Address>();
  /** Wishes by run, and those the person gave up there and may want again in another run. */
  readonly wishesOf = new Map<string, { kind: Kind; wishes: number[] }>();
  /** Every transaction and request of the app, with the run it was for. */
  readonly issued: Issued[] = [];
  /**
   * Where the person said: go on with this, also if `about` goes through. `from`: what was issued before it isn't
   * covered. Without a run it is for all of them.
   */
  readonly agreed: { from: number; run?: string; wish: number; about: Set<Hex> }[] = [];
  /** What was asked of a wallet that never answered, by its place in what the app remembers. */
  readonly unanswered = new Map<string, string>();
  /** Runs where that was an approval. The list leaves those out, and the run's own record can't say that it was one. */
  readonly brokeUnlisted = new Set<string>();
  readonly closedIn = new Set<string>();
  /**
   * Runs with a request that the service said it doesn't take. The app doesn't count on that, nor for what it makes
   * later at the same number of the Safe.
   */
  readonly refused = new Set<string>();
  /** Runs that asked a wallet for anything, or the service. */
  readonly askedIn = new Set<string>();
  /** What the app itself saw go through, and what it said about that in which run. */
  readonly sawLanding = new Set<Hex>();
  /** The requests of a Safe that a run was told about, each with its transaction. */
  readonly requestsToldIn = new Map<string, Set<string>>();
  readonly sawFailing = new Set<Hex>();
  /** Whoever heard of these before doesn't know whether they went through after that. */
  readonly wasUndone = new Set<Hex>();
  /** Said while its block couldn't be read. It can have been in another one since, so it is said once more. */
  readonly toldBlind = new Set<Hex>();
  readonly askedUnseen = new Set<Hex>();
  /** A run said that it can't tell about these. The app can have seen them since, but nobody heard that. */
  readonly leftUnclear = new Set<Hex>();
  readonly toldIn = new Map<string, Set<Hex>>();
  wasFull = false;
  isDamaged = false;
  wasDamaged = false;
  /** How much was issued before the last damage: only about that it can ask without knowing why. */
  damagedAt = 0;
  /** Runs whose last state couldn't be stored. */
  unstored = new Set<string>();
  readonly isLoose: boolean;
  readonly claims: { run: string; wish: number; hashes: Hex[]; said: string }[] = [];
  readonly down = new Set<string>();
  ignoresNonce: boolean;
  /** Nodes forget some of what was undone, and don't show it any more. */
  dropsUndone = false;
  /** Some answers come from a node that is a block or two behind. */
  hasLag = false;
  /** Such a node answered in the step that runs now. */
  heardLate = false;
  /** Mined again between the app's look and its question: that was right when it looked. */
  readonly minedMeanwhile = new Set<Hex>();
  /**
   * What the app said then. Without a known block nothing shows later that it never was undone, so each run that was
   * planned before can say it too. Once: `toldIn` holds what a run said.
   */
  readonly toldLate = new Set<Hex>();
  /** The second app that the person has for the same address. */
  otherIgnoresNonce = false;
  readonly askedNonces = new Map<Hex, number>();
  now = "";
  isClosed = false;
  storage: Record<string, string> = {};
  builds = 0;
  /** How often a wallet was asked to send something. */
  asked = 0;
  counter = 0;

  constructor(
    readonly seed: number,
    public script?: Script,
    /** Every kind of account in one story, and more that can go wrong. */
    readonly isMixed = false,
  ) {
    this.random = randomFrom(seed);
    const { random } = this;
    const threshold = random.chance(0.6) ? 1 : 2;
    this.kinds = random.pick([SAFE_KINDS, SAFE_KINDS, WALLET_KINDS, WALLET_KINDS, SMART_KINDS]);
    this.ignoresNonce = random.chance(0.12);
    if (isMixed) {
      const { safe, wallet, smart } = MORE_KINDS;
      const own = [...SAFE_KINDS, ...safe, ...WALLET_KINDS, ...wallet];
      this.kinds = [...own, ...(random.chance(0.4) ? [...SMART_KINDS, ...smart] : [])];
      this.dropsUndone = random.chance(0.5);
      this.hasLag = random.chance(0.5);
      this.otherIgnoresNonce = random.chance(0.3);
    }
    this.isLoose = script ? script.isLoose === true : random.chance(0.4);
    if (script) {
      this.kinds = script.kinds;
      this.ignoresNonce = script.ignoresNonce ?? false;
    }
    const needed = script ? (script.threshold ?? 1) : threshold;
    this.chain = new ChainModel(CHAIN, SAFE, [YOU, SECOND, OTHER], needed, [YOU, SECOND, OTHER, SMART], 4);
  }

  get hasSafe() {
    return this.kinds.includes("safe-pay");
  }

  decide(what: keyof Will, part: number): boolean {
    if (!this.script) return this.random.chance(part);
    return this.script.will[what] ?? (what === "isVisible" || what === "mines");
  }

  note(text: string) {
    vi.setSystemTime(Date.now() + 1000);
    this.log.push(text);
  }

  // --- The person's runs ---

  build(kind: Kind, wishes: number[], id: string): ConsolidationState {
    const isSafe = kind.startsWith("safe");
    const isSmart = kind.startsWith("smart");
    const holder = isSafe ? SAFE : isSmart ? SMART : YOU;
    const { threshold } = this.chain.now.safe;
    const isAtomic = !this.isLoose;
    const execution = (batch: string): TransactionStep["execution"] =>
      isSafe
        ? { via: "safe", safeAddress: SAFE, ownerAddress: YOU, threshold, safeVersion: "1.4.1", batchId: batch }
        : isSmart
          ? { via: "smart", smartAddress: SMART, atomic: isAtomic, batchId: batch }
          : undefined;
    const isPayment = kind.endsWith("pay");
    const isOnFar = kind.includes("far");
    const steps = /multi|gas/.test(kind) ? [wishes] : wishes.map((wish) => [wish]);
    const plan = steps.map((own, index): TransactionStep => {
      const [wish] = own;
      const batch = kind === "safe-batch" ? "batch" : `batch-${index}`;
      const tag = execution(batch) ? { execution: execution(batch) } : {};
      const amount = 1000n + BigInt(wish);
      const chainId = isOnFar ? FAR_CHAIN : CHAIN;
      const base = { id: idOf(own), status: "pending" as const, chainId, ...tag };
      if (isPayment) {
        const token = isOnFar ? FAR_USDC : USDC;
        return {
          ...base,
          type: "transfer",
          inputTokens: [makeToken(token, amount, chainId, { walletAddress: holder })],
          outputToken: makeToken(token, amount, chainId, { walletAddress: RECEIVER }),
          exactAmount: amount,
        };
      }
      if (kind.endsWith("bridge")) {
        return {
          ...base,
          type: "bridge",
          inputTokens: [makeToken(USDC, amount, CHAIN, { walletAddress: holder })],
          outputToken: makeToken(FAR_USDC, amount, FAR_CHAIN, { walletAddress: holder }),
        };
      }
      if (kind.endsWith("gas")) {
        const native = makeToken(zeroAddress, 10_000n, CHAIN, { walletAddress: holder });
        const to = own.map((one, at) => ({
          chainId: GAS_CHAINS[at],
          address: RECEIVER,
          amountWei: String(1000 + one),
        }));
        return { ...base, type: "gas-topup", inputTokens: [native], outputToken: native, gasTopUpDestinations: to };
      }
      const input = (one: number) =>
        makeToken(this.tokens.get(one) ?? DAI, 1000n + BigInt(one), CHAIN, { walletAddress: holder });
      return {
        ...base,
        type: "swap",
        quotedAt: Date.now(),
        inputTokens: [input(wish), ...own.slice(1).map(input)],
        outputToken: makeToken(USDC, 900n, CHAIN, { walletAddress: holder }),
      };
    });
    return {
      id,
      kind: isPayment ? "payment" : "consolidation",
      plan,
      currentStepIndex: 0,
      status: "ready",
      results: {},
      sourceTokens: [],
      prices: {},
      accounts: {
        [SAFE.toLowerCase()]: { kind: "safe", address: SAFE, ownerAddress: YOU, deployments: {}, fetchedAt: 0 },
        [SMART.toLowerCase()]: {
          kind: "smart",
          address: SMART,
          deployments: Object.fromEntries(
            [CHAIN, FAR_CHAIN].map((chainId) => [
              chainId,
              { chainId, atomic: isAtomic ? "supported" : ("unsupported" as const) },
            ]),
          ),
          fetchedAt: 0,
        },
      },
      destinationToken: isOnFar
        ? makeToken(FAR_USDC, 0n, FAR_CHAIN, { walletAddress: holder })
        : makeToken(USDC, 0n, CHAIN, { walletAddress: holder }),
      ...(isPayment ? { payment: { recipient: RECEIVER, amount: plan[0].exactAmount as bigint } } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  async open() {
    const { random } = this;
    const again = [...this.runs].filter(([id]) => this.givenUp(id).length > 0);
    let kind = random.pick(this.kinds);
    let wishes: number[] = [];
    const undone = [...this.wishesOf].filter(([id]) => this.undoneIn(id).length > 0);
    if (undone.length > 0 && random.chance(0.8)) {
      // The run says that it is done, and the money is back in the wallet, or never came for who it was for.
      const [id, planned] = random.pick(undone);
      wishes = this.undoneIn(id);
      kind = planned.kind;
      if (wishes.length === 1 && countOf(kind) === 2 && !kind.endsWith("gas"))
        kind = kind.startsWith("safe") ? "safe-swap" : kind.startsWith("smart") ? "smart-swap" : "swap";
      this.plannedAgain.set(`run-${this.wishesOf.size + 1}`, new Set(wishes));
      // One that has a hash and failed isn't done yet. When its page says later that it is, the person knows.
      const isSuccess = ({ status }: StepResult) => status === "success";
      const done = [...this.runs.values()].flatMap(({ results }) => Object.values(results).filter(isSuccess));
      this.doneBefore.set(`run-${this.wishesOf.size + 1}`, new Set(done.map((one) => one.transactionHash)));
      this.again++;
    } else if (again.length > 0 && random.chance(0.75)) {
      // The person left that run, and plans the same thing again.
      const [id] = random.pick(again);
      kind = this.wishesOf.get(id)?.kind as Kind;
      wishes = this.givenUp(id);
      // A plan is made of what is in the wallet now. What the app saw succeed isn't there any more.
      if (/multi|gas/.test(kind)) wishes = wishes.filter((wish) => !this.isSpent(wish));
      if (wishes.length === 1 && countOf(kind) === 2 && !kind.endsWith("gas"))
        kind = kind.startsWith("safe") ? "safe-swap" : kind.startsWith("smart") ? "smart-swap" : "swap";
    }
    if (this.isMixed && wishes.length > 0 && random.chance(0.5)) {
      // The same once more, and from another account when it is a payment.
      const pays: Kind[] = ["pay", "safe-pay", "smart-pay", "far-pay", "smart-far-pay"];
      if (pays.includes(kind)) kind = random.pick(pays);
    }
    const id = `run-${this.wishesOf.size + 1}`;
    if (wishes.length > 0) {
      for (const wish of wishes) {
        // A swap is planned from what is in the Safe now, so one that was executed is simply left out of that.
        const isExecuted = ({ hash }: Issued) => this.chain.requests.get(hash)?.isExecuted;
        const spent = kind.endsWith("pay")
          ? []
          : this.issued.filter((one) => one.wishes.includes(wish) && isExecuted(one));
        this.agree(id, wish, [...spent.map(({ hash }) => hash), ...this.heardFor(kind)]);
      }
    } else {
      for (let i = 0; i < countOf(kind); i++) {
        wishes.push(this.tokens.size + 1);
        this.tokens.set(this.tokens.size + 1, /multi|batch/.test(kind) && i === 1 ? USDC : DAI);
      }
    }
    this.wishesOf.set(id, { kind, wishes });
    this.note(`new ${kind} ${id} for ${wishes}`);
    await this.execute(this.build(kind, wishes, id));
  }

  /**
   * What a new run goes by when the app told before that something went through after all. Not for a payment: a page that
   * didn't say that they were paid is no yes to paying them twice, and what another run was told isn't either.
   */
  heardFor = (kind: Kind | undefined): Hex[] => (kind?.endsWith("pay") ? [] : [...this.known]);

  /** Done in this run and in no later one, and the network undid it. */
  undoneIn(id: string): number[] {
    const moved = new Set(this.chain.moves().map(({ wish }) => wish));
    return (this.finishedIn.get(id) ?? []).filter((wish) => !moved.has(wish) && !this.isWantedLater(id, wish));
  }
  /** What each run said was done, also when it is cleared from History. */
  readonly finishedIn = new Map<string, number[]>();
  /** Wishes that a run was planned for because what did them was undone: that they were done is no news then. */
  readonly plannedAgain = new Map<string, Set<number>>();
  /** What was done when that run was planned. What another run did after that is news again, and its page shows it. */
  readonly doneBefore = new Map<string, Set<string | undefined>>();
  again = 0;

  /** The app saw that this was done, and it still is. */
  isSpent(wish: number): boolean {
    return this.chain.moves().some((one) => one.wish === wish && this.isGone.has(one.hash));
  }
  /** What left the wallet while the app looked. The balance says so too, whatever becomes of the app's memory. */
  readonly isGone = new Set<Hex>();
  /** What a node that is behind says of every wallet, where a test has to choose. */
  nodeNonce: number | undefined;
  landed(hash: Hex) {
    this.sawLanding.add(hash);
    this.isGone.add(hash);
  }

  isDone(wish: number, state: ConsolidationState): boolean {
    return state.plan.some((step) => state.results[step.id]?.status === "success" && wishesOfStep(step).includes(wish));
  }

  isWantedLater(id: string, wish: number): boolean {
    const isLater = (other: string) => Number(other.slice(4)) > Number(id.slice(4));
    return [...this.wishesOf].some(([other, { wishes }]) => isLater(other) && wishes.includes(wish));
  }

  /** What isn't done in this run and in no other, as far as the app says. */
  givenUp(id: string): number[] {
    const isDone = (wish: number) => [...this.runs.values()].some((state) => this.isDone(wish, state));
    const kept = this.wishesOf.get(id)?.wishes ?? [];
    return kept.filter((wish) => !isDone(wish) && !this.isWantedLater(id, wish));
  }

  /** The first hash of a transaction that was sped up. */
  rootOf(hash: Hex): Hex {
    return this.spedUp.get(hash) ?? hash;
  }
  readonly spedUp = new Map<Hex, Hex>();

  /** Two transactions of a wallet for the same at one nonce: whichever lands, it is once. */
  isInstead(hash: Hex, other: Hex, wish: number): boolean {
    const { everMined, waiting } = this.chain;
    const [one, two] = [hash, other].map((each) => everMined.get(each) ?? waiting.find((tx) => tx.hash === each));
    const isFor = (each: Hex) =>
      this.issued.some((sent) => sent.hash === this.rootOf(each) && sent.wishes.includes(wish));
    // The nonce it really has, whatever the app asked for.
    const isSamePlace = one && two && !one.bundle && !two.bundle && one.from === two.from && one.nonce === two.nonce;
    return isSamePlace === true && isFor(hash) && isFor(other);
  }

  agree(run: string | undefined, wish: number, about: Iterable<Hex>) {
    const from = this.issued.length;
    const known = [...about];
    // Two transactions can execute the same request of a Safe, and only one of them does.
    const roots = known.map((hash) => this.rootOf(hash));
    // Also when it was sped up, and is known by its first hash.
    const mined = [...this.chain.everMined].filter(
      ([hash]) => known.includes(hash) || roots.includes(this.rootOf(hash)),
    );
    const requests = mined.flatMap(([, { moves }]) => moves.map(({ request }) => request));
    const all = [...roots, ...requests.filter((one) => one !== undefined)];
    this.agreed.push({ from, run, wish, about: new Set(all) });
  }

  issuedIn(run: string): Hex[] {
    return this.issued.filter((one) => one.run === run).map(({ hash }) => hash);
  }

  /** What the app asked for, by its place in the memory. After that was damaged it is made again from the runs. */
  behind(sendId: string): Issued[] {
    const entry = allSends().find((one) => one.id === sendId);
    // An entry without a hash can know what it was by what finished its step.
    const isByEnd = entry !== undefined && !entry.isBeside && entry.hashes.length === 0;
    const isRequest = (hash: Hex) => entry !== undefined && isPosted(entry) && entry.safe?.safeTxHash === hash;
    const isNamed = (hash: Hex) =>
      entry?.hashes.includes(hash) || (isByEnd && entry.doneBy?.hash === hash) || isRequest(hash);
    const own = this.issued.filter((one) => one.sendId === sendId || isNamed(one.hash));
    const [run, request] = sendId.split(":");
    if (request?.startsWith("0x")) {
      // Also what executed it: nothing else tells that where the request was never posted.
      const executes = (hash: Hex) => this.chain.everMined.get(hash)?.moves.some((move) => move.request === request);
      return this.issued.filter(({ hash }) => hash === request || executes(hash));
    }
    return own.length > 0 || !this.runs.has(run) ? own : this.issued.filter((one) => one.run === run);
  }

  /** What such a node hid, when the tab closed before the app could say so. The next run says it then. */
  noteHidden() {
    if (!this.heardLate) return;
    for (const { doneBy } of allSends())
      if (doneBy?.isMissing && this.chain.mined(doneBy.hash)) this.toldLate.add(doneBy.hash);
  }

  /** The person goes on in this run after these went through, so it doesn't ask about them again. */
  noteAnswered(run: string, landed: FoundSend[]) {
    this.toldIn.set(run, new Set([...(this.toldIn.get(run) ?? []), ...landed.map(({ hash }) => hash)]));
    const heard = this.requestsToldIn.get(run) ?? new Set();
    this.requestsToldIn.set(run, new Set([...heard, ...this.requestsOf(landed)]));
  }
  /** One transaction can execute two requests of a Safe, and a late node can show them one after the other. */
  requestsOf(landed: FoundSend[]): string[] {
    const sends = allSends();
    return landed.flatMap(({ id, hash }) => {
      const { safe } = sends.find((one) => one.id === id) ?? {};
      return safe ? [`${hash}:${safe.safeTxHash}`] : [];
    });
  }

  async execute(state: ConsolidationState, askAgain?: Hex, goOnAnyway?: GoOnAnyway) {
    const { id } = state;
    this.now = id;
    this.isClosed = false;
    this.noteHidden();
    this.heardLate = false;
    this.minedMeanwhile.clear();
    this.justMissed.clear();
    if (!this.knownAt.has(id)) this.knownAt.set(id, new Set(this.known));
    this.save(state);
    if (goOnAnyway?.landed) this.noteAnswered(id, goOnAnyway.landed);
    const generator = executeConsolidationPlan(parse(stringify(state)), this.wallet, {
      onInterimState: (next) => this.save(next),
      askAgain,
      goOnAnyway,
    });
    this.isRunning = true;
    for await (const next of generator) {
      this.save(next);
      if (this.isClosed) break;
    }
    this.isRunning = false;
    if (this.isClosed) {
      localStorage.clear();
      for (const [key, value] of Object.entries(this.storage)) localStorage.setItem(key, value);
      this.isClosed = false;
      this.reload();
    }
    const after = this.runs.get(id);
    if (!after) return this.note(`  ${id} was never stored`);
    this.note(
      `  ${id} ${after.status} ${after.plan.map((step) => `${step.id}:${step.status}${after.results[step.id]?.error ? `(${after.results[step.id].error?.code})` : ""}`).join(" ")}`,
    );
    this.check(after);
    const { wishes = [] } = this.wishesOf.get(id) ?? {};
    const done = wishes.filter((wish) => this.isDone(wish, after));
    this.finishedIn.set(id, done);
    if (done.length > 0 && !this.script && this.random.chance(0.2)) {
      const depth = 1 + this.random.below(this.chain.lag);
      this.undo(depth);
      this.note(`${id} is done, and the last ${depth} blocks are undone`);
    }
    if (done.length > 0 && !this.script && this.random.chance(0.2)) this.forgetBlocks();
  }

  /** What is finished has no block any more, as when it comes from an earlier version. */
  forgetBlocks() {
    const raw = localStorage.getItem("octocash:sends");
    if (this.isDamaged || raw === null || finishedSends().length === 0) return;
    // While the answer to damage is only in this tab, it counts for the list as it was. The app would ask once more.
    if (isDamagedText(raw)) return;
    const value = JSON.parse(raw);
    const hashes: Hex[] = [];
    for (const one of value.sends) {
      if (!one?.doneBy?.blockHash) continue; // damaged, and the answer to that couldn't be stored
      hashes.push(one.doneBy.hash);
      one.doneBy = { hash: one.doneBy.hash };
    }
    try {
      localStorage.setItem("octocash:sends", JSON.stringify(value));
    } catch {
      return; // the storage is full
    }
    for (const hash of hashes) this.unseen.add(hash);
    if (hashes.length > 0) this.note(`nobody knows the block of ${hashes.map((hash) => hash.slice(0, 8))}`);
  }
  /** Those, until the app looked for one and it wasn't there. If it is mined again before that, nothing can show it. */
  readonly unseen = new Set<Hex>();
  /** It wasn't there when the app looked just now. The app can close before it noted that. */
  readonly justMissed = new Set<Hex>();
  /** What is asked for now can't know about those. */
  agreeUnseen(wishes: number[]) {
    const mined = [...this.unseen].filter((hash) => this.chain.mined(hash));
    for (const hash of this.undoneBefore) if (this.isMinedAgainAtOnce(hash)) mined.push(hash);
    if (mined.length > 0) for (const wish of wishes) this.agree(this.now, wish, mined);
  }
  /** The app saw these undone, and then lost its memory. Their runs say that they are done. */
  readonly undoneBefore = new Set<Hex>();
  /** Within a minute of when its step was done: then only the memory told it from the first time. */
  isMinedAgainAtOnce(hash: Hex): boolean {
    const block = this.chain.blocks.find(({ txs }) => txs.some((tx) => tx.hash === hash));
    const results = [...this.runs.values()].flatMap((state) =>
      state.plan.map((step) => ({ at: step.executedAt, result: state.results[step.id] })),
    );
    // Records of this version have the block, so there it shows.
    if (results.some(({ result }) => result?.minedIn?.some((one) => one.hash === hash))) return false;
    const doneAt = results.find(
      ({ result }) =>
        result?.status === "success" &&
        [result.transactionHash, ...(result.alsoSent ?? []).map((one) => one.hash)].includes(hash),
    )?.at;
    return block !== undefined && doneAt !== undefined && block.at <= doneAt + 60_000;
  }
  /** While the app is between its first look and the wallet. */
  meanwhile() {
    const { chain, random } = this;
    if (this.script || !random.chance(0.1)) return;
    const [tx] = chain.waiting.filter(
      (one) => this.wasUndone.has(one.hash) && (one.bundle || one.nonce === chain.nonceOf(one.from)),
    );
    if (!tx) return;
    if (tx.bundle) chain.mineBundle(tx);
    else chain.mine(tx);
    this.minedMeanwhile.add(tx.hash);
    this.note(`  meanwhile ${tx.hash.slice(0, 8)} is mined again`);
  }

  /** The page is opened anew: all that is left is what was stored. */
  reload() {
    const isNoted = (hash: Hex) => allSends().some(({ doneBy }) => doneBy?.hash === hash && doneBy.isMissing);
    for (const hash of this.justMissed) if (!isNoted(hash)) this.unseen.add(hash);
    this.justMissed.clear();
    forgetUnsavedSends();
    forgetUnsavedConsolidations();
    this.show(this.unstored);
    this.unstored.clear();
  }
  /** The person goes on in the other tab, on the same storage. Only one of them can run at a time (run-lock.ts). */
  switchTab() {
    const [back, backRecords, unstored] = [leaveTab(), leaveRecordsTab(), new Set(this.unstored)];
    const { otherTab } = this;
    this.otherTab = () => {
      back();
      backRecords();
      this.unstored = unstored;
    };
    this.unstored = new Set();
    otherTab?.();
    this.show([...unstored, ...this.unstored]);
  }
  otherTab: (() => void) | undefined;
  /** These look here as this tab has them. */
  show(ids: Iterable<string>) {
    for (const run of ids) {
      const known = getSnapshot()[run];
      if (known) this.runs.set(run, parse(stringify(known)));
      else this.runs.delete(run);
      // What became of that isn't stored, so it can have asked a wallet.
      if (known?.plan.some(({ status }) => status === "executing")) this.askedIn.add(run);
    }
    const known = allSends();
    for (const one of this.issued) {
      const entry = known.find(({ id }) => id === one.sendId);
      // Its hash didn't fit in the storage.
      if (entry && entry.hashes.length === 0 && !entry.bundleId) one.isAnswered = false;
    }
    for (const [run, told] of this.toldIn) {
      for (const hash of [...told]) {
        if (known.some(({ toldHash, acceptedBy }) => toldHash === hash && acceptedBy?.includes(run))) continue;
        // Nor did the answer to that, so it is asked once more.
        told.delete(hash);
        this.toldBlind.add(hash);
      }
    }
    // The answer to that question can be what wasn't stored.
    if (this.wasDamaged && isIncomplete()) this.isDamaged = true;
  }
  /** The page can be reloaded at any moment, and the other tab can clear History while this one runs. */
  mayReload(part = 0.002) {
    if (this.script || this.isClosed || !this.isRunning || !this.random.chance(part)) return;
    if (this.random.chance(0.3)) {
      this.note("  meanwhile in the other tab:");
      const shownHere = new Map(this.runs);
      this.switchTab();
      this.clearHistory();
      this.switchTab();
      // What only the other tab saw finish was never shown as done here.
      for (const [id, state] of shownHere) this.runs.set(id, state);
      return;
    }
    this.closeTab();
    this.note("  the page is reloaded");
  }
  isRunning = false;

  save(state: ConsolidationState): boolean {
    if (this.isClosed) return true;
    this.mayReload(0.01);
    if (this.isClosed) return true;
    const copy: ConsolidationState = parse(stringify(state));
    this.runs.set(state.id, copy);
    const isStored = saveConsolidationRecord(copy);
    if (isStored) this.unstored.delete(state.id);
    else this.unstored.add(state.id);
    return isStored;
  }

  /** The tab is gone: what happens after this in the executor never happened. */
  closeTab() {
    // What was posted can have come on the list later, when the other tab cleared History.
    const last =
      openSends()
        .filter((one) => !isPosted(one))
        .at(-1) ?? openSends().at(-1);
    if (last && last.hashes.length === 0 && !last.bundleId) {
      this.unanswered.set(last.id, this.now);
      this.askedIn.add(this.now);
    }
    // A smart wallet's step that was stored as executing, and no bundle: the app can't see that it asked for nothing.
    const isSmart = this.wishesOf.get(this.now)?.kind.startsWith("smart");
    if (isSmart && storedRecord(this.now)?.plan.some(({ status }) => status === "executing"))
      this.askedIn.add(this.now);
    this.closedIn.add(this.now);
    this.isClosed = true;
    this.storage = { ...localStorage };
  }

  // --- The wallet ---

  wishesNow(step?: string): number[] {
    const state = this.runs.get(this.now);
    if (!state) return [];
    const current = state.plan.find(({ status, id }) => (step ? id === step : status === "executing"));
    const batch = current?.execution?.batchId;
    return state.plan
      .filter((one) => one === current || (batch && one.execution?.batchId === batch))
      .flatMap(wishesOfStep);
  }

  /** The request that the app just wrote down. */
  listed(): { sendId?: string } {
    const last = openSends().at(-1);
    const isKnown = last && (this.unanswered.has(last.id) || this.issued.some(({ sendId }) => sendId === last.id));
    // One that was made from the records of a run has its name, and is an old one.
    if (!last || isKnown || last.id.includes(":") || last.runId !== this.now || last.hashes.length > 0 || last.bundleId)
      return {};
    return { sendId: last.id };
  }

  /** Nothing that was called done, and was undone since, loses its place without a word. */
  checkPlace(wallet: Address, nonce: number, asked: number) {
    if (this.script || nonce !== asked || this.wasDamaged) return;
    for (const tx of this.chain.waiting) {
      if (tx.from !== wallet || tx.nonce !== nonce || tx.bundle || this.askedNonces.get(tx.hash) !== nonce) continue;
      const own = this.issued.find((one) => one.hash === this.rootOf(tx.hash) && one.isAnswered);
      const isDone = [...this.runs.values()].some(({ results }) =>
        Object.values(results).some(
          ({ status, transactionHash }) => status === "success" && transactionHash === tx.hash,
        ),
      );
      if (!own || !isDone || own.run === this.now) continue;
      const about = allSends().filter((one) => one.hashes.includes(tx.hash));
      const isTold = about.some(({ acceptedBy = [] }) => acceptedBy.some((one) => one.startsWith(this.now)));
      if (about.length > 0 && !isTold)
        this.problem(`${this.now} takes the place of ${tx.hash.slice(0, 8)} without a word`);
    }
  }

  /** An error that doesn't say what happened. */
  breakDown(): never {
    const { sendId } = this.listed();
    if (sendId) this.unanswered.set(sendId, this.now);
    else this.brokeUnlisted.add(this.now);
    this.note("  wallet: it can't say what went wrong, and nothing was sent");
    throw new Error("Internal JSON-RPC error.");
  }

  async sendTransaction(asking: {
    account: Address;
    to: Address;
    data?: Hex;
    value?: bigint;
    nonce?: number;
  }): Promise<Hex> {
    const { chain } = this;
    const request = { ...asking, account: this.hereOf(asking.account) };
    if (this.isClosed) throw new Error("closed");
    this.asked++;
    this.askedIn.add(this.now);
    const listed = this.listed();
    if (this.decide("breaks", 0.02)) this.breakDown();
    if (this.decide("rejects", 0.08)) {
      this.note("  wallet: rejected");
      throw Object.assign(new Error("User rejected the request."), { code: 4001 });
    }
    const asked = request.nonce ?? chain.nextNonce(request.account);
    const nonce = this.ignoresNonce ? chain.nextNonce(request.account) : asked;
    const isSilent = this.decide("closes", 0.12);
    if (isSilent) this.closeTab();
    if (isSilent && this.decide("neverSends", 0.4)) {
      this.note("  wallet: the tab closes, nothing was sent");
      throw new Error("closed");
    }
    if (nonce < chain.nonceOf(request.account)) {
      this.note(`  wallet: nonce ${nonce} too low`);
      throw new Error(`nonce too low: next nonce ${chain.nonceOf(request.account)}, tx nonce ${nonce}`);
    }
    const isVisible = this.decide("isVisible", 0.85);
    this.checkPlace(request.account, nonce, asked);
    // It should have replaced one of the app's own, and goes out beside that. The app has to say before that both can
    // go through, unless this wallet app showed that it uses the nonce it is asked for.
    const beside = chain.waiting.filter(
      (tx) =>
        nonce !== asked &&
        tx.from === request.account &&
        this.issued.some((one) => one.hash === tx.hash) &&
        (this.askedNonces.get(tx.hash) ?? tx.nonce) === asked,
    );
    const tx = chain.add({
      from: request.account,
      nonce,
      to: request.to,
      data: request.data ?? "0x",
      value: request.value,
      isVisible,
      ...(this.decide("fails", 0.06) ? { failures: 1 } : {}),
    });
    this.askedNonces.set(tx.hash, asked);
    const isForSafe = request.to === SAFE;
    const wishes = isForSafe ? this.wishesNow() : chain.wishesIn([request]);
    if (beside.length > 0) this.besideOld.add(tx.hash);
    const issued: Issued = { run: this.now, wishes, hash: tx.hash, ...listed };
    this.agreeUnseen(wishes);
    this.issued.push(issued);
    if (tx.failures) this.note("  (this one fails)");
    this.note(
      `  wallet: ${tx.hash.slice(0, 8)} for ${wishes} at nonce ${nonce}${nonce === asked ? "" : ` instead of ${asked}`}${tx.isVisible ? "" : ", unseen by the nodes"}`,
    );
    if (isSilent) {
      this.note("  the tab closes before the answer");
      if (this.decide("mines", 0.4)) chain.mine(tx);
      throw new Error("closed");
    }
    const refuse = (what: string): never => {
      this.note(`  wallet: ${what}, and the answer is that its nonce is too low`);
      const isHidden = this.decide("hidesNonce", 0.3);
      throw new Error(`nonce too low${isHidden ? "" : `: next nonce ${nonce + 1}, tx nonce ${nonce}`}`);
    };
    if (this.decide("answersLate", 0.04)) {
      const before = chain.waiting.filter((one) => one.from === tx.from && !one.bundle && one.nonce < nonce);
      for (const one of before.sort((a, b) => a.nonce - b.nonce)) chain.mine(one);
      if (chain.mine(tx)) refuse("it was mined");
    }
    if (nonce === chain.nonceOf(tx.from) && this.decide("losesNonce", 0.04)) {
      chain.mine(chain.add({ from: tx.from, nonce, to: tx.from, data: "0x" }));
      refuse("something else was mined at its nonce");
    }
    if (this.decide("mines", 0.6)) chain.mine(tx);
    issued.isAnswered = true;
    return tx.hash;
  }

  async receipt(hash: Hex, onReplaced?: (found: unknown) => void) {
    const { chain } = this;
    const found = chain.mined(hash);
    if (found?.tx.status === "success") this.landed(hash);
    else if (found) this.sawFailing.add(hash);
    if (found) return this.receiptOf(found.tx, found.block);
    const tx = chain.waiting.find((one) => one.hash === hash);
    if (tx) {
      for (let block = chain.latest; block >= 0; block--) {
        const other = chain.blocks[block].txs.find((one) => one.from === tx.from && one.nonce === tx.nonce);
        if (!other) continue;
        const isSame = other.to === tx.to && other.data === tx.data;
        const reason = isSame ? "repriced" : other.to === other.from && other.data === "0x" ? "cancelled" : "replaced";
        const transaction = { ...other, from: realOf(other.from), input: other.data };
        onReplaced?.({ reason, replacedTransaction: {}, transaction });
        if (isSame && other.status === "success") this.landed(other.hash);
        return this.receiptOf(other, block);
      }
    }
    throw new Error("Timed out while waiting for the receipt");
  }

  receiptOf(tx: Mined, block: number) {
    const { hash, to, from, status } = tx;
    const blockHash = this.chain.blocks[block].hash;
    const account = tx.bundle?.account ?? from;
    const real = (topic: Hex) => topic.replace(account.slice(2).toLowerCase(), realOf(account).slice(2).toLowerCase());
    const logs = tx.logs.map((log) => ({ ...log, topics: log.topics.map(real) }));
    return { transactionHash: hash, to, from: realOf(from), status, logs, blockNumber: BigInt(block), blockHash };
  }

  /** The network that the wallet is on. */
  network = CHAIN;
  /** How the model calls this wallet there. */
  hereOf(wallet: Address, network = this.network): Address {
    return network === FAR_CHAIN ? farOf(wallet) : wallet;
  }

  wallet = {
    account: { address: YOU } as Account,
    chain: { id: CHAIN } as Chain,
    switchChain: async ({ id }: { id: number }) => {
      this.network = id;
    },
    addChain: async () => {},
    sendTransaction: (request: never) => this.sendTransaction(request),
    signTypedData: async ({ account, ...typed }: { account: Address; message: { nonce: bigint } }) => {
      if (this.isClosed) throw new Error("closed");
      if (this.decide("rejects", 0.05)) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return signatureFor(account, hashTypedData(typed as never));
    },
    sendCalls: async ({ account, calls }: { account: Address; calls: { to: Address; data?: Hex }[] }) => {
      const { chain } = this;
      if (this.isClosed) throw new Error("closed");
      this.asked++;
      this.askedIn.add(this.now);
      const listed = this.listed();
      if (this.decide("breaks", 0.02)) this.breakDown();
      if (this.decide("rejects", 0.08)) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      const isSilent = this.decide("closes", 0.12);
      if (isSilent) this.closeTab();
      if (isSilent && this.decide("neverSends", 0.4)) throw new Error("closed");
      const tx = chain.addBundle(this.hereOf(account), calls);
      if (this.decide("fails", 0.06)) tx.failures = 1;
      const wishes = chain.wishesIn(calls);
      const issued: Issued = { run: this.now, wishes, hash: tx.hash, ...listed };
      this.agreeUnseen(wishes);
      this.issued.push(issued);
      const end = `${tx.failures ? ", and it fails" : ""}${isSilent ? ", and the tab closes" : ""}`;
      this.note(`  smart wallet: ${tx.bundle?.id} ${tx.hash.slice(0, 8)} for ${wishes}${end}`);
      if (this.decide("mines", 0.6)) chain.mineBundle(tx);
      if (isSilent) throw new Error("closed");
      issued.isAnswered = true;
      return { id: tx.bundle?.id as string };
    },
    getCallsStatus: async ({ id }: { id: string }) => {
      if (this.down.has("bundles")) throw new Error("unknown bundle id");
      const tx = this.chain.bundles.get(id) as Tx;
      const found = this.chain.mined(tx.hash);
      if (!found) return { status: "pending", receipts: [] };
      return {
        status: found.tx.status === "success" ? "success" : "failure",
        receipts: [this.receiptOf(found.tx, found.block)],
      };
    },
    waitForCallsStatus: async ({ id }: { id: string }) => {
      const status = await this.wallet.getCallsStatus({ id } as never);
      const { receipts } = status as { status: string; receipts: { status: string; transactionHash: Hex }[] };
      for (const one of receipts) {
        if (one.status === "success") this.landed(one.transactionHash);
        else this.sawFailing.add(one.transactionHash);
      }
      if ((status as { status: string }).status !== "pending") return status;
      throw Object.assign(new Error("Timed out"), { name: "WaitForCallsStatusTimeoutError" });
    },
  } as unknown as WalletClient<HttpTransport, Chain, Account>;

  // --- The outside world ---

  /** What was undone can go through once more, and then that is news. */
  undo(depth: number) {
    const gone = this.chain.undo(depth);
    for (const hash of gone) {
      this.wasUndone.add(hash);
      // Its memory is gone already, so nothing tells this from the first time.
      if (this.isDamaged) this.undoneBefore.add(hash);
      this.sawLanding.delete(hash);
      this.isGone.delete(hash);
      for (const told of this.toldIn.values()) told.delete(hash);
    }
    if (!this.dropsUndone) return;
    for (const tx of this.chain.waiting) if (gone.includes(tx.hash) && this.random.chance(0.4)) tx.isVisible = false;
  }

  readonly node = (network = CHAIN) => {
    const { chain } = this;
    /** A node only knows its own network. */
    const isHere = (tx: Tx) => isFar(tx) === (network === FAR_CHAIN);
    const findMined = (hash: Hex) => {
      const found = chain.mined(hash);
      return found && isHere(found.tx) ? found : undefined;
    };
    const asked = (name: string) => {
      this.mayReload();
      if (this.down.has(name)) throw new Error("the node is down");
    };
    const notFound = (name: string) => Object.assign(new Error("not found"), { name });
    const safe = (block?: bigint) => chain.stateAt(block === undefined ? undefined : Number(block)).safe;
    const node = {
      getBlockNumber: async () => BigInt(chain.latest),
      getBlock: async (which: { blockNumber?: bigint; blockTag?: string; blockHash?: Hex }) => {
        asked("block");
        const { blockNumber, blockTag, blockHash } = which;
        const named = blockHash && chain.blocks.findIndex(({ hash }) => hash === blockHash);
        if (named === -1) throw new Error("no such block");
        const number = BigInt(
          named ?? blockNumber ?? (blockTag === "safe" || blockTag === "finalized" ? chain.final : chain.latest),
        );
        const transactions = chain.blocks[Number(number)].txs
          .filter(isHere)
          .map((tx) => ({ ...tx, from: realOf(tx.from), input: tx.data }));
        const { hash, at } = chain.blocks[Number(number)];
        return { number, hash, transactions, timestamp: BigInt(Math.floor(at / 1000)) };
      },
      getTransactionCount: async ({ address, blockNumber }: { address: Address; blockNumber?: bigint }) => {
        if (this.nodeNonce !== undefined) return this.nodeNonce;
        asked("nonce");
        const wallet = this.hereOf(address, network);
        return chain.nonceOf(wallet, blockNumber === undefined ? undefined : Number(blockNumber));
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        asked("receipt");
        const found = findMined(hash);
        if (!found && this.unseen.delete(hash)) this.justMissed.add(hash);
        if (!found) throw notFound("TransactionReceiptNotFoundError");
        return this.receiptOf(found.tx, found.block);
      },
      getTransaction: async ({ hash }: { hash: Hex }) => {
        const found = findMined(hash);
        const tx = found?.tx ?? chain.waiting.find((one) => one.hash === hash && one.isVisible && isHere(one));
        if (!tx) throw notFound("TransactionNotFoundError");
        return { ...tx, from: realOf(tx.from), input: tx.data, blockNumber: found ? BigInt(found.block) : null };
      },
      getLogs: async ({ fromBlock }: { fromBlock: bigint }) =>
        network === FAR_CHAIN
          ? []
          : chain.blocks[Number(fromBlock)].txs.flatMap(({ logs }) => logs.filter(({ address }) => address === SAFE)),
      readContract: async (call: {
        address: Address;
        functionName: string;
        args: readonly [Address, Hex];
        blockNumber?: bigint;
      }) => {
        if (call.functionName === "nonce") {
          asked("safe");
          return BigInt(safe(call.blockNumber).nonce);
        }
        if (call.functionName === "balanceOf") return chain.balance(call.address, this.hereOf(call.args[0], network));
        throw new Error(`the model has no ${call.functionName}`);
      },
      multicall: async () => {
        asked("safe");
        const { owners, threshold, nonce } = safe();
        return [owners, BigInt(threshold), BigInt(nonce), "1.4.1"];
      },
    };
    if (!this.hasLag) return { ...node, network };
    const late = Object.entries(node).map(([name, call]) => [
      name,
      (...args: never[]) => this.fromLateNode(() => (call as (...args: never[]) => unknown)(...args)),
    ]);
    return { ...(Object.fromEntries(late) as typeof node), network };
  };
  /** Each node has its own last block. */
  fromLateNode<T>(answer: () => T): T {
    if (!this.hasLag || !this.random.chance(0.05)) return answer();
    const last = this.chain.blocks.splice(-(1 + this.random.below(2)));
    this.heardLate = true;
    try {
      return answer();
    } finally {
      this.chain.blocks.push(...last);
    }
  }

  install() {
    const { chain, random } = this;
    // Every line of the log is a second later, so what happened first is the same each time.
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    vi.clearAllMocks(); // what they were called with adds up over many sequences
    localStorage.clear();
    room = Number.POSITIVE_INFINITY;
    isTooMuch = undefined;
    forgetUnsavedSends();
    forgetUnsavedConsolidations();
    this.otherTab = undefined;
    vi.mocked(getPublicClient).mockImplementation(this.node as never);
    vi.mocked(sleep).mockImplementation(async () => {
      if (!this.script && random.chance(0.05)) {
        const depth = 1 + random.below(chain.lag);
        this.undo(depth);
        this.note(`  while the app waits the last ${depth} blocks are undone`);
        const [ready] = chain.waiting.filter((tx) => !tx.bundle && tx.nonce === chain.nonceOf(tx.from));
        if (ready && random.chance(0.5)) chain.mine(ready);
      }
      chain.mineEmpty();
    });
    // The wallet's own client is on the network that the wallet is on.
    const hereOn = (client: unknown, wallet: Address) =>
      this.hereOf(wallet, (client as { network?: number } | undefined)?.network);
    vi.mocked(getTransactionCount).mockImplementation(async (client, { address: wallet }) => {
      if (this.down.has("nonce")) throw new Error("the node is down");
      const address = hereOn(client, wallet);
      // Only what the node can see.
      let next = this.fromLateNode(() => chain.nonceOf(address));
      while (chain.waiting.some((tx) => tx.isVisible && tx.from === address && tx.nonce === next)) next++;
      return next;
    });
    vi.mocked(estimateGas).mockImplementation(async (client, { account, to, data = "0x" }) => {
      this.meanwhile();
      try {
        chain.simulate(hereOn(client, account as Address), to as Address, data);
      } catch (error) {
        throw new ExecutionRevertedError({ message: `execution reverted: ${(error as Error).message}` });
      }
      return 100_000n;
    });
    vi.mocked(waitForTransactionReceipt).mockImplementation(
      async (_client, { hash, onReplaced }) => (await this.receipt(hash, onReplaced as never)) as never,
    );
    const swapCall = ({ token, amount }: { token: Address; amount: bigint }, output: { token: Address }) => {
      // Every quote is a little different, as in real life.
      const args = [amount - 1000n, token, amount, output.token, 900n - BigInt(this.builds++ % 5)] as const;
      return { to: ROUTER, data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "swap", args }) };
    };
    vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => {
      this.meanwhile();
      return { ...out, amount: 900n };
    });
    vi.mocked(buildDeloraCalls).mockImplementation(async (inputs, output) => ({
      calls: [inputs].flat().map((input) => swapCall(input, output)),
      minOutputAmount: 1n,
    }));
    vi.mocked(executeDeloraSwap).mockImplementation(async (inputs, output, send, hints) => {
      const approve = {
        data: "0x095ea7b300000000000000000000000055555555555555555555555555555555555555550000000000000000000000000000000000000000000000000000000000000001" as Hex,
      };
      const holder = inputs[0].walletAddress;
      const isBare = holder === SAFE || (holder === SMART && !this.isLoose);
      const calls = inputs.flatMap((input) => [
        ...(!isBare && (this.script ? this.script.approves : this.builds % 2) ? [{ ...approve, to: input.token }] : []),
        swapCall(input, output),
      ]);
      const [transactionHash, logs] = await send("swap", CHAIN, holder, calls, "atomic-steps", hints);
      return { amount: deriveSwapOutputAmount(logs.flat() as never, output), transactionHash };
    });
    vi.mocked(executeCCTPBurn).mockImplementation(async (input, _output, send, _type, hints) => {
      const { data } = swapCall(input, { token: zeroAddress });
      const [transactionHash] = await send(
        "burn",
        CHAIN,
        input.walletAddress,
        [{ to: MESSENGER, data }],
        "atomic-steps",
        hints,
      );
      return [transactionHash, CHAIN];
    });
    vi.mocked(getGasRefuelQuote).mockImplementation(async (fromChainId, toChainId, target) => ({
      provider: "gaszip" as const,
      fromChainId,
      toChainId,
      depositWei: target,
      expectedWei: target,
      minDeliveredWei: target,
      tx: { ...swapCall({ token: DAI, amount: target }, { token: USDC }), value: target },
    }));
    vi.mocked(simulateCallLogs).mockResolvedValue({ revertReason: "it fails" } as never);
    vi.mocked(getPendingSafeTxs).mockImplementation(async (_chain, _safe, from) => {
      if (this.down.has("service")) throw new Error("ExternalAPIError: down");
      return structuredClone([...chain.requests.values()].filter((one) => !one.isExecuted && one.nonce >= from));
    });
    vi.mocked(getSafeTx).mockImplementation(async (_chain, hash) => {
      if (this.down.has("service")) throw new Error("ExternalAPIError: down");
      return structuredClone(chain.requests.get(hash) ?? null);
    });
    vi.mocked(proposeSafeTx).mockImplementation(async (chainId, safe, payload, permission) => {
      const { sender: wallet, nonce: number, contractTransactionHash } = payload;
      spendPermission(permission, { kind: "post", chainId, wallet, safe, number, safeTxHash: contractTransactionHash });
      if (this.isClosed) throw new Error("closed");
      if (this.down.has("service")) throw new Error("fetch failed");
      this.askedIn.add(this.now);
      if (this.decide("refuses", 0.08)) {
        this.note("  service: refused");
        this.refused.add(this.now);
        throw new Error("SafeServiceError: Proposing Safe transaction failed (422): no");
      }
      const { contractTransactionHash: safeTxHash, sender, signature, nonce, to, value, data, operation } = payload;
      if (!chain.requests.has(safeTxHash)) {
        chain.requests.set(safeTxHash, {
          ...{ safeTxHash, nonce, to, value, data, operation },
          isExecuted: false,
          isSuccessful: null,
          transactionHash: null,
          confirmations: [{ owner: sender, signature, signatureType: "EOA" }],
          confirmationsRequired: 2,
        });
      }
      const wishes = this.wishesNow();
      this.askedIn.add(this.now);
      this.agreeUnseen(wishes);
      // "Ask again" for a request whose number is gone: who agreed to that one beside another agreed to this one.
      for (const { hash, run } of this.issued) {
        const old = chain.requests.get(hash);
        const isGone = old && !old.isExecuted && old.nonce < chain.now.safe.nonce && chain.final >= chain.latest - 4;
        if (run !== this.now || !isGone) continue;
        for (const { about, run: other, wish } of [...this.agreed]) {
          if (!about.has(hash)) continue;
          about.add(safeTxHash);
          // And the other way round, now that this one is the later of the two.
          if (other) this.agree(this.now, wish, this.issuedIn(other));
        }
      }
      // The very same request again is the same thing.
      if (!this.issued.some((one) => one.hash === safeTxHash && one.run === this.now))
        this.issued.push({ run: this.now, wishes, hash: safeTxHash });
      this.note(`  posted ${safeTxHash.slice(0, 8)} for ${wishes} at number ${nonce}`);
      if (!this.script && random.chance(0.1))
        throw new Error("ExternalAPIError: Safe Transaction Service didn't answer in time");
      if (!this.script && random.chance(0.1)) {
        this.closeTab();
        throw new Error("closed");
      }
    });
  }

  happens() {
    const { chain, random } = this;
    const waiting = [...chain.requests.values()].filter((one) => !one.isExecuted);
    const events: (() => string | undefined)[] = [
      () => {
        const ready = chain.waiting.filter((tx) => tx.bundle || tx.nonce === chain.nonceOf(tx.from));
        if (ready.length === 0) return undefined;
        const tx = random.pick(ready);
        if (tx.bundle) chain.mineBundle(tx);
        else chain.mine(tx);
        return `mined ${tx.hash.slice(0, 8)}`;
      },
      () => {
        chain.mineEmpty(1 + random.below(6));
        return "time passes";
      },
      () => {
        const depth = 1 + random.below(chain.lag);
        this.undo(depth);
        return `the last ${depth} blocks are undone`;
      },
      () => {
        // Something else of the person's own, or a cancellation.
        const tx = chain.add({ from: YOU, nonce: chain.nonceOf(YOU), to: YOU, data: "0x" });
        chain.mine(tx);
        return `you used nonce ${tx.nonce} for something else`;
      },
      () => {
        const { nonce } = chain.add({ from: YOU, nonce: chain.nextNonce(YOU), to: YOU, data: "0x", isVisible: false });
        return `you sent something else at nonce ${nonce}, unseen by the nodes`;
      },
      () => {
        const found = chain.waiting.find((tx) => realOf(tx.from) === YOU);
        if (!found) return undefined;
        const { from, nonce, to, data, value } = found;
        const tx = chain.add({ from, nonce, to, data, value });
        this.spedUp.set(tx.hash, this.rootOf(found.hash));
        for (const one of [...this.issued]) if (one.hash === found.hash) this.issued.push({ ...one, hash: tx.hash });
        if (random.chance(0.5)) chain.mine(tx);
        return `sped up ${found.hash.slice(0, 8)} as ${tx.hash.slice(0, 8)}`;
      },
      () => {
        room = room === Number.POSITIVE_INFINITY ? used() : Number.POSITIVE_INFINITY;
        this.wasFull = true;
        return room < Number.POSITIVE_INFINITY ? "the storage is full" : "the storage has room again";
      },
      () => (random.chance(0.3) ? this.damage() : undefined),
      () => {
        this.reload();
        return "the page is reloaded";
      },
      () => {
        this.switchTab();
        return "the other tab";
      },
      () => {
        this.down.add(random.pick(["nonce", "receipt", "safe", "service", "block", "bundles"]));
        return `down: ${[...this.down]}`;
      },
    ];
    if (this.isMixed) {
      events.push(
        () => {
          if (!random.chance(0.4)) return undefined;
          vi.setSystemTime(Date.now() + 32 * 86_400_000);
          chain.mineEmpty(chain.lag + 1);
          return "a month passes";
        },
        () => {
          [this.ignoresNonce, this.otherIgnoresNonce] = [this.otherIgnoresNonce, this.ignoresNonce];
          this.wallet = { ...this.wallet } as typeof this.wallet;
          return "the same address in another app";
        },
        () => {
          const lost = chain.waiting.filter((tx) => realOf(tx.from) === YOU && !tx.bundle);
          if (lost.length === 0) return undefined;
          // Its nonces are free again. When only the nodes forget it, the wallet can still bring it back.
          if (random.chance(0.5)) chain.waiting = chain.waiting.filter((tx) => !lost.includes(tx));
          else for (const tx of lost) tx.isVisible = false;
          return `forgotten: ${lost.map(({ hash }) => hash.slice(0, 8))}`;
        },
        () => (random.chance(0.3) ? this.loseList() : undefined),
        () => (random.chance(0.3) ? this.goBack() : undefined),
      );
    }
    if (this.hasSafe) {
      const safeEvents = [
        () => {
          chain.executeOther(OTHER);
          return "another transaction in the Safe";
        },
        () => {
          const threshold = random.chance(0.6) ? 1 : 2;
          chain.setThreshold(threshold);
          return `the Safe needs ${threshold}`;
        },
        () => {
          if (waiting.length === 0) return undefined;
          chain.sign(random.pick(waiting), random.pick([SECOND, OTHER]));
          return "another owner signs";
        },
        () => {
          if (waiting.length === 0) return undefined;
          const request = random.pick(waiting);
          chain.approve(request, SECOND);
          if (random.chance(0.5)) return "the second wallet approves on chain";
          // And it sends that request too. Once it is sent, the others are as quick.
          const run = this.issued.find(({ hash }) => hash === request.safeTxHash)?.run;
          for (const { execution, status } of this.runs.get(run ?? "")?.plan ?? []) {
            if (execution?.via === "safe" && status !== "success") execution.executorAddress = SECOND;
          }
          return `the second wallet approves on chain, and sends ${run} from now on`;
        },
        () => {
          if (waiting.length === 0) return undefined;
          return chain.executeRequest(random.pick(waiting), OTHER) ? "another owner executes a request" : undefined;
        },
        () => {
          // A service for the owners puts what is ready in one transaction.
          const inOrder = waiting
            .filter(({ nonce }) => nonce >= chain.now.safe.nonce)
            .sort((a, b) => a.nonce - b.nonce);
          const ready = inOrder.filter(({ nonce }, index) => nonce === chain.now.safe.nonce + index);
          if (ready.length < 2) return undefined;
          for (const request of ready) for (const owner of [SECOND, OTHER]) chain.sign(request, owner);
          const tx = chain.executeTogether(ready, OTHER, random.chance(0.5));
          if (!tx) return undefined;
          this.together++;
          return `${ready.length} requests are executed in one transaction ${tx.hash.slice(0, 8)}`;
        },
        () => {
          // The run goes on with another sending wallet.
          const state = [...this.runs.values()].at(-1);
          const step = state?.plan.find(({ status }) => status === "failed");
          if (!state || step?.execution?.via !== "safe") return undefined;
          const { executorAddress } = step.execution;
          for (const one of state.plan) {
            if (one.execution?.via !== "safe" || one.status === "success") continue;
            one.execution = { ...one.execution, executorAddress: executorAddress ? undefined : SECOND };
          }
          return `${state.id} is sent by ${executorAddress ? "you" : "the second wallet"} now`;
        },
      ];
      events.push(...safeEvents, ...safeEvents);
    }
    const text = random.pick(events)();
    if (text) this.note(text);
  }

  /** "run:hash" of what the person knows to lose its place to that run. */
  readonly mayReplace = new Set<string>();

  /** One press on the page of a stopped run. */
  async press(state: ConsolidationState) {
    const { random } = this;
    const { id } = state;
    const step = state.plan.find(({ status }) => status === "failed");
    const left = state.plan.filter(isLeft).flatMap(wishesOfStep);
    for (const wish of left) {
      // Another run did it already, and its page says so: going on with this one asks for it once more.
      const isAgain = this.plannedAgain.get(id)?.has(wish) === true;
      const isNew = ({ results }: ConsolidationState) =>
        Object.values(results).some(
          ({ status, transactionHash }) => status === "success" && !this.doneBefore.get(id)?.has(transactionHash),
        );
      // A payment that another run made after this one was planned is no part of it: going on needs the question.
      const isPay = this.wishesOf.get(id)?.kind.endsWith("pay") === true;
      const isDoneBefore = ({ plan, results }: ConsolidationState) =>
        plan.some(
          (one) =>
            results[one.id]?.status === "success" &&
            wishesOfStep(one).includes(wish) &&
            one.executedAt !== undefined &&
            one.executedAt < state.createdAt,
        );
      const others = [...this.runs.values()].filter(
        (one) => one.id !== id && (!isAgain || isNew(one)) && this.isDone(wish, one) && (!isPay || isDoneBefore(one)),
      );
      // What it names can be another run's: two equal payments, and one of them went through.
      const named = others.flatMap((one) => Object.values(one.results).map((result) => result.transactionHash as Hex));
      // A step with two payments names one of them, and that page says that both are done. What didn't go through by then
      // isn't in that.
      const done = others.flatMap((one) => this.issuedIn(one.id)).filter((hash) => this.chain.everMined.has(hash));
      this.agree(id, wish, [...named, ...done, ...this.heardFor(this.wishesOf.get(id)?.kind)]);
    }
    const isSafe = step?.execution?.via === "safe";
    if (!step) {
      this.note(`resume ${id}`);
      return this.execute(state);
    }
    const code = state.results[step.id]?.error?.code ?? step.error?.code;
    const wishes = state.plan
      .filter((one) => one === step || (one.execution && one.execution.batchId === step.execution?.batchId))
      .flatMap(wishesOfStep);
    const record = isSafe ? state.metadata?.safe?.proposals?.[step.execution?.batchId as string] : undefined;
    const error = step.error;
    const { paidBefore } = error ?? {};
    if (paidBefore) {
      const hashes = paidBefore.map(({ hash }) => hash);
      const choice = random.chance(0.5) ? "second" : random.chance(0.5) ? "close" : "retry";
      this.note(`${id} is told that it was paid already: ${choice}`);
      // Only a tab with an older page offers Retry there, and that is no yes to paying them twice.
      if (choice === "retry") return this.execute(withRetry(state) as ConsolidationState);
      for (const hash of hashes) this.known.add(this.rootOf(hash));
      // Without room, or once the list lost what the page names, nothing can keep the answer: it is asked once more.
      const isKept =
        !this.isDamaged &&
        room === Number.POSITIVE_INFINITY &&
        paidBefore.every((one) => allSends().some((send) => send.id === one.id));
      if (choice === "second" && isKept) for (const one of paidBefore) this.paidOnPurpose.add(`${id}:${one.id}`);
      if (choice === "second") {
        for (const wish of wishes)
          this.agree(
            id,
            wish,
            hashes.map((hash) => this.rootOf(hash)),
          );
        return this.execute(withRetry(state) as ConsolidationState, undefined, answerOf(state));
      }
      const closed = withAlreadyPaid(state);
      if (!closed) return this.problem(`${id} can't be closed as paid`);
      this.save(closed);
      noteHeard(id, paidBefore, true, true);
      return this.check(closed);
    }
    // Going on there is an answer about what was named, and nothing else.
    if (QUESTIONS.has(code ?? "") && random.chance(0.4)) {
      const isForgotten = error?.areUntraceable === true && random.chance(0.5);
      const named = (error?.sends ?? []).flatMap((one) => this.behind(one).map(({ hash }) => hash));
      const isIncomplete = code === "EARLIER_SENDS_UNREADABLE";
      const says = `${error?.title}. ${error?.message}`;
      const said = SAYS_BOTH[code ?? ""];
      if (said && !said.test(says)) this.problem(`${id} asks, and doesn't say what can happen: ${says}`);
      if (isIncomplete) {
        this.goOnDamaged();
      } else if (code === "WOULD_CANCEL_EARLIER") {
        // It says that the earlier one won't go through, so that isn't a yes to both.
        for (const hash of named) this.mayReplace.add(`${id}:${this.rootOf(hash)}`);
      } else if (!isForgotten) for (const wish of wishes) this.agree(id, wish, named);
      // The person looked in the wallet. Only what really isn't there.
      if (!isForgotten || named.length === 0) {
        this.note(`${isForgotten ? "it isn't in the wallet" : "go on anyway"} with ${id}`);
        return this.execute(withRetry(state) as ConsolidationState, undefined, answerOf(state, isForgotten));
      }
    }
    const old = Date.now() - 86_400_000;
    const again = () => {
      const next = withRetry(state) as ConsolidationState;
      return { ...next, plan: next.plan.map((one) => ({ ...one, quotedAt: old })) };
    };
    // "Send again anyway", or "Continue anyway" after something went through.
    const isOwn = OWN_QUESTIONS.has(code ?? "") && !error?.isRepeated;
    if ((isOwn || code === "EARLIER_SEND_LANDED") && random.chance(0.5)) {
      const says = `${error?.title}. ${error?.message}`;
      if (!SAYS_BOTH[code as string].test(says)) this.problem(`${id} doesn't say what may have been sent: ${says}`);
      const about = isOwn ? this.issuedIn(id) : (error?.landed ?? []).map(({ hash }) => hash);
      for (const wish of wishes) this.agree(id, wish, about);
      this.note(`${isOwn ? "send again anyway" : "go on after that"} in ${id}`);
      const { asked } = this;
      // An answer that couldn't be stored is asked for again: after a reload nobody would know it.
      // Nor one about something that the list doesn't have, as after a visit of an earlier version.
      const isListed = (error?.landed ?? []).every((one) => allSends().some(({ id }) => id === one.id));
      const isWell = this.down.size === 0 && !this.hasLag && !this.isDamaged && !this.wasFull && isListed;
      await this.execute(again(), undefined, answerOf(state));
      if (isWell) this.checkWayOn(id, step.id, code as string, asked, error);
      return;
    }
    // Everything else first looks what happened, and never sends it a second time.
    const retry = async () => {
      this.note(`retry ${id}`);
      await this.execute(again());
    };
    if (paymentPause(state) === "PAYMENT_UNCERTAIN" && random.chance(0.5)) return this.sendAgain(state, wishes[0]);
    // The page only has that button for a request that the other owners may have (safe-wait.ts).
    if (record && mayBePosted(record) && random.chance(code === "SAFE_TX_SUPERSEDED" ? 0.7 : 0.1)) {
      this.note(`ask again ${id}`);
      return this.execute(withRetry(state) as ConsolidationState, record.safeTxHash);
    }
    if (state.payment && record && random.chance(0.15)) {
      const unpaid = await provenUnpaid(state);
      const kept = unpaid && withKeptMoney(unpaid);
      if (!kept) return;
      this.note(`keep the money ${id}`);
      this.save(kept);
      return this.check(kept);
    }
    const isInQueue = record && record.status !== "superseded" && record.posted;
    const skipped = random.chance(0.3) && !isInQueue ? withSkip(state) : null;
    if (skipped) {
      this.note(`skip ${step.id} in ${id}`);
      return this.execute(skipped);
    }
    return retry();
  }

  /** After the answer to a question the same one doesn't come back, unless something was sent again. */
  checkWayOn(id: string, stepId: string, code: string, asked: number, before?: TransactionError) {
    const now = this.runs.get(id);
    const step = now?.plan.find((one) => one.id === stepId);
    const isSame = step?.status === "failed" && (now?.results[stepId]?.error?.code ?? step.error?.code) === code;
    const why = reasonOf(step?.error);
    // Another reason is a new question. Only where nobody can tell which calls are left, it really can't be sent again.
    if (!isSame || this.asked !== asked || why !== reasonOf(before) || step?.error?.isPartUnknown) return;
    // It went through while the app looked.
    if (this.minedMeanwhile.size > 0) return;
    // A smart wallet can have forgotten what it sent. Then there is only Skip.
    if (this.wishesOf.get(id)?.kind.startsWith("smart")) return;
    // So is one that comes to light only now, under an id that the answer couldn't name. That one has to be answered too.
    const unnamed = step?.error?.sends?.some((send) => !(before?.sends ?? []).includes(send));
    if (unnamed && !step?.error?.isRepeated) return;
    this.problem(`${id} asks ${code} again after the answer, and nothing was sent (${why})`);
  }

  async sendAgain(state: ConsolidationState, wish: number) {
    this.agree(state.id, wish, this.issuedIn(state.id));
    this.note(`send ${state.id} again, although both can arrive`);
    const next = withSendAgain(state);
    if (next) await this.execute(next, undefined, answerOf(state));
  }

  /** Something in the browser damages what the app remembers. */
  damage() {
    const raw = localStorage.getItem("octocash:sends");
    if (raw === null || openSends().length === 0) return undefined;
    let value: { sends?: unknown };
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined; // damaged already, and the answer to that couldn't be stored
    }
    if (!Array.isArray(value.sends)) return undefined;
    const [first, ...others] = value.sends;
    const damaged = this.random.pick([
      "{oops",
      raw.slice(0, raw.length / 2),
      "[]",
      JSON.stringify({ ...value, sends: [null, ...others] }),
      JSON.stringify({ ...value, sends: [{ ...first, wallet: undefined }, ...others] }),
      JSON.stringify({ ...value, sends: "gone" }),
    ]);
    try {
      localStorage.setItem("octocash:sends", damaged);
    } catch {
      return undefined; // the storage is full
    }
    this.isDamaged = true;
    this.wasDamaged = true;
    this.damagedAt = this.issued.length;
    // What it saw and said is gone with it.
    this.sawLanding.clear();
    for (const hash of this.wasUndone) this.undoneBefore.add(hash);
    this.toldIn.clear();
    this.paidOnPurpose.clear();
    return `what was sent before is damaged: ${damaged.slice(0, 20)}`;
  }

  /** The app's own list is gone, and History isn't. It can only notice that when a run says that it was on the list. */
  loseList() {
    const raw = localStorage.getItem("octocash:sends");
    if (raw === null || openSends().length === 0 || room < Number.POSITIVE_INFINITY) return undefined;
    const runs = new Set(openSends().map(({ runId }) => runId));
    if ([...runs].some((id) => !storedRecord(id))) return undefined; // gone from both: nothing can tell
    localStorage.removeItem("octocash:sends");
    this.reload();
    if (!isIncomplete()) {
      localStorage.setItem("octocash:sends", raw);
      return undefined;
    }
    this.forgotten();
    return "the list of what was sent is gone";
  }
  /** What the app saw, said and noted is gone. */
  forgotten() {
    this.isDamaged = true;
    this.wasDamaged = true;
    this.damagedAt = this.issued.length;
    this.sawLanding.clear();
    for (const hash of this.wasUndone) this.undoneBefore.add(hash);
    this.toldIn.clear();
    this.paidOnPurpose.clear();
  }

  /** The runs as a version without the list saved them, which is where everybody comes from. */
  goBack() {
    if (this.issued.length > 3 || this.hasUndone || this.wasDamaged || room < Number.POSITIVE_INFINITY)
      return undefined;
    const runs = localStorage.getItem("octocash:consolidations");
    if (!runs || allSends().some(({ runId }) => !storedRecord(runId))) return undefined;
    localStorage.setItem("octocash:consolidations", asBefore(runs));
    localStorage.removeItem("octocash:sends");
    this.forgotten();
    this.isDamaged = false;
    this.reload();
    this.show([...this.runs.keys()]);
    return "the runs are those of an earlier version";
  }
  get hasUndone() {
    return this.wasUndone.size > 0;
  }

  /** A claim from History, outside every run. */
  async claimFromHistory() {
    const { chain, random } = this;
    const call = { to: ROUTER, data: "0x57ecfd28" as Hex };
    const account = this.wallet.account as Account;
    const ask = (answer?: GoOnAnyway) =>
      claimGate(answer).ask({
        ...{ chainId: CHAIN, from: YOU, call },
        nextNonce: async () => getTransactionCount(this.wallet, { address: account.address }),
      });
    let replaced: string[] = [];
    let going: Awaited<ReturnType<typeof ask>> | undefined;
    try {
      going = await ask();
    } catch (problem) {
      const error = createTransactionError(problem);
      this.note(`claim from History: ${error.code}`);
      if (!isQuestion(error) || !random.chance(0.5)) return;
      if (error.code === "WOULD_CANCEL_EARLIER" && !SAYS_BOTH[error.code].test(error.message))
        this.problem(`the claim doesn't say what happens: ${error.message}`);
      if (error.code === "EARLIER_SENDS_UNREADABLE") this.goOnDamaged();
      replaced = error.sends ?? [];
      going = await ask(answerTo(error)).catch(() => undefined);
    }
    if (!going || going.nonce === undefined) return;
    const taken = chain.waiting.filter((tx) => tx.from === YOU && !tx.bundle).map((tx) => tx.nonce);
    // Such a wallet goes past what it has waiting itself, whatever we ask for.
    const nonce = this.ignoresNonce ? Math.max(chain.nonceOf(YOU) - 1, ...taken) + 1 : going.nonce;
    if (nonce < chain.nonceOf(YOU)) return this.note(`the claim was refused at nonce ${nonce}`);
    const lost = chain.waiting.filter((tx) => tx.from === YOU && tx.nonce === nonce && !tx.bundle);
    const told = new Set(replaced.flatMap((one) => this.behind(one).map(({ hash }) => this.rootOf(hash))));
    for (const tx of lost) {
      const own = this.issued.find((one) => one.hash === this.rootOf(tx.hash) && one.isAnswered);
      // While the node couldn't tell the next nonce, the app asked for none, and doesn't know which one it got.
      const isAtNonce = allSends().some((one) => one.hashes.includes(tx.hash) && one.nonce === nonce);
      // It executes a request of a Safe whose number is used for good, or that somebody else executed: it can only fail.
      const { safe } = allSends().find((one) => one.hashes.includes(tx.hash)) ?? {};
      const isExecuted = safe !== undefined && chain.requests.get(safe.safeTxHash)?.isExecuted === true;
      const isUsed =
        safe !== undefined && !safe.isAnyNumber && (isExecuted || chain.stateAt(chain.final).safe.nonce > safe.number);
      if (isUsed && chain.tryOut(tx).length === 0) continue;
      // An approval moves nothing, and the step asks for it again.
      if (own?.wishes.length && !told.has(this.rootOf(tx.hash)) && isAtNonce && !this.wasDamaged)
        this.problem(`a claim takes the place of ${tx.hash.slice(0, 8)} without a word`);
    }
    const tx = chain.add({ from: YOU, nonce, to: YOU, data: "0x" }); // it moves nothing that counts here
    if (random.chance(0.6)) chain.mine(tx);
    this.note(`a claim from History at nonce ${nonce}`);
  }
  /** "We can't read all your earlier transactions", and the person goes on. */
  goOnDamaged() {
    this.isDamaged = false;
    // It says that there may be one "we don't know of". What a saved run still names, the app can know.
    // The question of another run names it too, and that doesn't say what it was.
    const records = (localStorage.getItem("octocash:consolidations") ?? "").replace(/"sends":\[[^\]]*\]/g, "");
    const unknown = this.issued.filter(({ hash }) => !records.includes(hash)).map(({ hash }) => hash);
    for (const wish of this.tokens.keys()) this.agree(undefined, wish, unknown);
  }

  clearHistory() {
    this.note("clear the history");
    // As the page does it (use-consolidation-records.ts).
    const ids = Object.keys(getSnapshot());
    const left = removeRuns(ids, (gone) => clearConsolidationRecords(gone, []));
    // The person saw how those ended, also where that couldn't be stored.
    for (const id of ids) if (!left.includes(id)) this.unstored.delete(id);
    return left.length === 0;
  }

  // --- The rules ---

  problem(text: string): never {
    throw new Error(`Seed ${this.seed}: ${text}\n${this.log.join("\n")}`);
  }

  /** What the app says now has to be true now, and what it calls not sent must never arrive. */
  check(state: ConsolidationState) {
    const { chain } = this;
    const byBatch = new Map<string, { out: bigint; wishes: number[] }>();
    if (state.id === this.now) this.checkQuestion(state);
    for (const step of state.plan) {
      const result = state.results[step.id];
      const [wish, ...more] = wishesOfStep(step);
      if (result?.status === "success" && state.id === this.now) {
        // Its block can be undone while the app waits for something else.
        const hash = result.transactionHash as Hex;
        const did = (chain.mined(hash)?.tx ?? chain.everMined.get(hash))?.moves.filter(
          (one) => one.wish === wish || more.includes(one.wish),
        );
        // One transaction can execute two equal requests, and this run counts its own.
        const own = state.metadata?.safe?.proposals?.[step.execution?.batchId as string]?.safeTxHash;
        const move = did?.find(({ request }) => request !== undefined && request === own) ?? did?.[0];
        for (const one of [wish, ...more]) {
          if (!chain.everMoved.has(one)) this.problem(`${step.id} is called done, but w${one} never moved`);
        }
        // Later runs can undo a block; only what was just said is looked at.
        if (step.executedAt && !this.seen.has(`${state.id}:${step.id}`)) {
          this.seen.add(`${state.id}:${step.id}`);
          if (!move) this.problem(`${step.id} is called done with ${result.transactionHash}, which didn't do it`);
          if (move.request) this.counted.add(`${move.request}:${state.id}`);
          // One step with several transactions only says what the last try gave.
          if (more.length > 0 || step.type === "gas-topup") continue;
          const key = `${move.hash}:${step.execution?.batchId ?? ""}`;
          const { out, wishes } = byBatch.get(key) ?? { out: 0n, wishes: [] };
          byBatch.set(key, { out: out + (result.actualOutput?.amount ?? 0n), wishes: [...wishes, wish] });
        }
      }
      const outcome = runOutcome(state).steps.get(step.id);
      const isSettled = step.status === "failed" || step.status === "skipped";
      const isPaymentOut = state.payment !== undefined && paymentMayBeOut(state);
      if (isSettled && outcome?.mayBeSent === false && !isPaymentOut)
        for (const one of [wish, ...more]) this.claim(state.id, one, "the page says it wasn't sent");
    }
    // What moved money once counts for one run, and one transaction can do that for several requests of a Safe.
    const movesIn = (hash: string) => (chain.mined(hash as Hex)?.tx ?? chain.everMined.get(hash as Hex))?.moves ?? [];
    for (const step of state.plan) {
      const hash = step.status === "success" ? step.transactionHash : undefined;
      if (!hash) continue;
      const own = wishesOfStep(step);
      const counting = [...this.runs.values()].filter(({ plan }) =>
        plan.some((one) => one.id === step.id && one.status === "success" && one.transactionHash === hash),
      );
      const times = movesIn(hash).filter((move) => own.includes(move.wish)).length;
      const names = counting.map(({ id }) => id).join(" and for ");
      if (counting.length > Math.max(1, times)) this.problem(`${hash.slice(0, 8)} counts for ${names}`);
      if (counting.length > 1) this.shared++;
    }
    for (const [key, said] of byBatch) {
      const hash = key.split(":")[0];
      const byRequest = new Map<string, bigint>();
      for (const { request = "", wish, out } of movesIn(hash)) {
        if (said.wishes.includes(wish)) byRequest.set(request, (byRequest.get(request) ?? 0n) + out);
      }
      const outs = [...byRequest.values()];
      if (!outs.includes(said.out)) this.problem(`${hash.slice(0, 8)} gave ${outs}, and the app says ${said.out}`);
    }
  }
  readonly seen = new Set<string>();
  /** Requests of the Safe that a run said were done for it. */
  readonly counted = new Set<string>();
  /** How often one transaction rightly counted for two runs, and how often several requests went in one. */
  shared = 0;
  together = 0;
  /** What had gone through when the app told that something sent before did. */
  readonly known = new Set<Hex>();
  /** Those of them from before a run was planned. */
  readonly knownAt = new Map<string, Set<Hex>>();
  /** "run:hash" where the person chose "Send a second payment". */
  readonly paidOnPurpose = new Set<string>();
  /** Those that should have replaced something, and went out beside it. */
  readonly besideOld = new Set<Hex>();

  /** Whether this can still do something, as far as the chain goes. */
  canLand(hash: Hex): boolean {
    const { chain } = this;
    const request = chain.requests.get(hash);
    if (request) return !request.isExecuted && request.nonce >= chain.now.safe.nonce;
    const root = this.rootOf(hash);
    return chain.waiting.some(
      (tx) => this.rootOf(tx.hash) === root && (tx.bundle || tx.nonce >= chain.nonceOf(tx.from)),
    );
  }

  /** Whether the chain and the wallet show for good what became of it, to somebody who got its hash. */
  isPlain({ hash, isAnswered }: Issued): boolean {
    const { chain } = this;
    if (!isAnswered || this.down.size > 0) return false;
    const found = chain.mined(hash);
    if (found) return found.block <= chain.final;
    const tx = chain.waiting.find((one) => one.hash === hash);
    if (!tx || tx.bundle || !tx.isVisible) return false;
    // An equal one at its nonce can be this one, sped up in the wallet, unless the app knows its hash.
    const used = chain.blocks
      .flatMap(({ txs }) => txs)
      .find(({ from, nonce }) => from === tx.from && nonce === tx.nonce);
    const isOwn = allSends().some(({ hashes }) => used !== undefined && hashes.includes(used.hash));
    if (used && used.to === tx.to && used.data === tx.data && !isOwn) return false;
    return chain.nonceOf(tx.from, chain.final) > tx.nonce;
  }

  /** A question has to be about something that is really so, or that the app can't know. */
  checkQuestion(state: ConsolidationState) {
    const { chain } = this;
    const step = state.plan.find(({ status }) => status === "failed");
    const error = step?.error;
    if (!step || !error) return;
    const { code } = error;
    if (code === "EARLIER_SENDS_UNREADABLE" && !this.isDamaged) this.problem(`${state.id}: nothing is damaged`);
    if (code === "SEND_UNCERTAIN" || code === "PAYMENT_UNCERTAIN") {
      const wishes = wishesOfStep(step);
      for (const { run, hash, wishes: others } of this.issued)
        if (run === state.id && others.some((wish) => wishes.includes(wish))) this.leftUnclear.add(this.rootOf(hash));
      // Or its request is the very one that another run posted: then that one can have paid for it.
      const record = state.metadata?.safe?.proposals?.[step.execution?.batchId as string];
      const isPostedToo = this.issued.some(
        ({ run, hash }) => run !== state.id && hash === record?.safeTxHash && chain.requests.has(hash),
      );
      // A signature was asked for and given: whoever has that can execute it.
      const isSigned = (record?.confirmations.length ?? 0) > 0;
      if (!this.askedIn.has(state.id) && !isPostedToo && !isSigned && !this.heardLate)
        this.problem(`${state.id} can't tell what it sent, and never asked a wallet`);
    }
    if (code === "EARLIER_SEND_OPEN" || code === "WOULD_CANCEL_EARLIER") {
      const { sends = [] } = error;
      if (sends.length === 0) this.problem(`${state.id} asks about nothing`);
      for (const id of sends) {
        const found = this.behind(id);
        const doneBy = allSends().find((one) => one.id === id)?.doneBy;
        if (doneBy && !doneBy.blockHash) this.askedUnseen.add(doneBy.hash);
        // The app notes that it posts a request before it does, so it can't know that this one never arrived.
        const [, request] = id.split(":");
        const isNeverPosted = request?.startsWith("0x") && found.length === 0 && !chain.requests.has(request as Hex);
        const isLost =
          isNeverPosted ||
          (id.includes(":0x") && this.refused.has(id.split(":")[0])) ||
          this.unanswered.has(id) ||
          (id.includes(":asked:") && this.brokeUnlisted.has(id.split(":")[0])) ||
          (id.includes(":") && this.isLostIn(id.split(":")[0]));
        // With the claims gone too, nobody knows any more for which run something counts.
        // What the network refused never became a transaction. Only its nonce tells, and then a node has to answer.
        // Its nonce can also be free again, or not used for good yet.
        const asked = allSends().find((one) => one.id === id);
        const isNonceFree = asked?.nonce !== undefined && asked.nonce >= chain.nonceOf(asked.wallet, chain.final);
        const isUnreadable =
          found.length === 0 && (isNonceFree || ["nonce", "block", "receipt"].some((one) => this.down.has(one)));
        // The record of its run says that there was one more, and not which: nothing can show that it is over.
        const isUnnamed = /:asked:(before:|beside$)|:unanswered$/.test(id);
        const hasCause =
          isUnnamed ||
          (this.wasDamaged && (found.length === 0 || found.some((one) => this.issued.indexOf(one) < this.damagedAt))) ||
          isLost ||
          isUnreadable ||
          this.heardLate ||
          found.some((one) => this.minedMeanwhile.has(one.hash) || this.canLand(one.hash) || !this.isPlain(one));
        if (!hasCause) this.problem(`${state.id} asks about ${id}, and that is over`);
      }
    }
    if (code === "EARLIER_SEND_LANDED") {
      if (!SAYS_BOTH[code].test(`${error.title}. ${error.message}`)) this.problem(`${state.id}: ${error.title}`);
      // Both are asked until there is an answer.
      const { paidBefore } = error;
      for (const { id, hash, from } of paidBefore ?? []) {
        const move = chain.moves().find((one) => one.hash === hash && wishesOfStep(step).includes(one.wish));
        if (!move) this.problem(`${state.id} says that ${hash.slice(0, 8)} paid this, and it didn't`);
        // One transaction can hold two payments, and the second one be named later.
        if (this.paidOnPurpose.has(`${state.id}:${id}`))
          this.problem(`${state.id} asks about ${hash.slice(0, 8)} again after the answer`);
        if (!from) this.problem(`${state.id} doesn't say who paid`);
      }
      if (paidBefore) return;
      const paysSame = chain
        .moves()
        .filter(({ wish }) => state.payment !== undefined && wishesOfStep(step).includes(wish))
        .map(({ hash }) => hash);
      const told = this.toldIn.get(state.id) ?? new Set();
      const { landed = [] } = error;
      const named = landed.map(({ hash }) => hash);
      const heard = this.requestsToldIn.get(state.id) ?? new Set();
      const isOtherRequest = this.requestsOf(landed).some((one) => !heard.has(one));
      // This run said that it takes the place of that one. So it has to say that it went through, whoever knew.
      const isReplacedHere = (hash: Hex) =>
        allSends().some(
          ({ toldHash, acceptedBy = [] }) =>
            toldHash === hash && acceptedBy.some((one) => one.startsWith(`${state.id}:`) && one.endsWith(":replaces")),
        );
      if (named.some((hash) => paysSame.includes(hash) && !told.has(hash)))
        this.problem(`${state.id} doesn't say that this very payment arrived`);
      const isNews =
        isOtherRequest ||
        named.some(isReplacedHere) ||
        // One node just said that it is not there. That costs a message, and no money.
        this.heardLate ||
        named.some(
          (hash) =>
            !this.sawLanding.has(hash) ||
            this.isUnfinished(hash) ||
            this.toldLate.has(hash) ||
            this.wasUndone.has(this.rootOf(hash)) ||
            this.toldBlind.delete(hash) ||
            this.isNeverSaid(hash) ||
            this.isSecondOne(hash) ||
            // A question about it was the last that was heard, and nobody knows in which block it was.
            this.askedUnseen.delete(hash) ||
            // The app can't see then whether it is still in the block that the person heard of.
            this.down.has("receipt"),
        );
      // Until there is an answer it says the same. Not to a run that was planned after it was said.
      const wasSaid = (hash: Hex) => told.has(hash) || this.knownAt.get(state.id)?.has(this.rootOf(hash));
      if (!isNews && named.every(wasSaid))
        this.problem(`${state.id} says that something went through, and that was known`);
      for (const hash of named) {
        this.known.add(this.rootOf(hash));
        this.leftUnclear.delete(this.rootOf(hash));
        if (this.down.has("receipt")) this.toldBlind.add(hash);
        if (this.heardLate) this.toldLate.add(hash);
      }
    }
  }

  isLostIn(run: string): boolean {
    return this.closedIn.has(run) || [...this.unanswered.values()].includes(run);
  }

  /** The app saw it go through, and its step still isn't called done. */
  isUnfinished(hash: Hex): boolean {
    return this.issued
      .filter((one) => one.hash === hash)
      .some(
        ({ run, wishes }) =>
          !wishes.every((wish) =>
            [...this.runs.values()].some((state) => state.id === run && this.isDone(wish, state)),
          ),
      );
  }

  /** Its run couldn't tell whether it went through, and then something else finished the step. */
  isNeverSaid(hash: Hex): boolean {
    const root = this.rootOf(hash);
    const isSaid = [...this.runs.values()].some((state) =>
      Object.values(state.results).some(
        ({ status, transactionHash }) => status === "success" && this.rootOf(transactionHash as Hex) === root,
      ),
    );
    return this.leftUnclear.has(root) && !isSaid;
  }

  /** The person sent it again and both went through, and the page of that run only names the other one. */
  isSecondOne(hash: Hex): boolean {
    const root = this.rootOf(hash);
    if (this.known.has(root)) return false;
    const isNamed = (run: string, one: Hex) =>
      Object.values(this.runs.get(run)?.results ?? {}).some(
        ({ status, transactionHash }) => status === "success" && this.rootOf(transactionHash as Hex) === one,
      );
    return this.issued.some(
      (own) =>
        own.hash === root &&
        !isNamed(own.run, root) &&
        this.issued.some(
          (other) => other.run === own.run && `${other.wishes}` === `${own.wishes}` && isNamed(own.run, other.hash),
        ),
    );
  }

  claim(run: string, wish: number, said: string) {
    // One that failed on the chain did fail: that a block is undone later doesn't make this wrong when it was said.
    // So did one that lost its nonce: to a cancellation, say.
    const { chain } = this;
    const hasFailed = (hash: Hex) => {
      if (this.sawFailing.has(hash)) return true;
      if (chain.mined(hash)) return chain.mined(hash)?.tx.status === "reverted";
      const tx = chain.waiting.find((one) => one.hash === hash);
      return tx !== undefined && !tx.bundle && tx.nonce < chain.nonceOf(tx.from);
    };
    const own = this.issued.filter((one) => one.run === run && one.wishes.includes(wish)).map(({ hash }) => hash);
    const hashes = own.filter((hash) => !hasFailed(hash) && !this.besideOld.has(hash));
    this.claims.push({ run, wish, hashes, said });
    this.note(`  ${run} says w${wish} wasn't sent`);
  }

  /** Everything that can still land does, and what moves money a second time goes first. */
  finish() {
    const { chain, random } = this;
    this.note("the end: everything that can land does");
    if (this.hasSafe && random.chance(0.6)) chain.setThreshold(1);
    const done = () => new Set(chain.moves().map(({ wish }) => wish));
    for (let turn = 0; turn < 60; turn++) {
      for (const request of chain.requests.values()) {
        if (request.isExecuted || request.nonce !== chain.now.safe.nonce) continue;
        for (const owner of [SECOND, OTHER]) chain.sign(request, owner);
      }
      const twice = done();
      const ready = chain.waiting.filter((tx) => tx.bundle || tx.nonce === chain.nonceOf(tx.from));
      const rank = (tx: Tx) =>
        chain.tryOut(tx).some(({ wish }) => twice.has(wish)) ? 2 : chain.tryOut(tx).length > 0 ? 1 : 0;
      const [tx] = ready.sort((a, b) => rank(b) - rank(a));
      if (tx && (rank(tx) > 0 || tx.bundle)) {
        if (tx.bundle) chain.mineBundle(tx);
        else chain.mine(tx);
        continue;
      }
      const request = [...chain.requests.values()].find((one) => !one.isExecuted && one.nonce === chain.now.safe.nonce);
      if (request && chain.executeRequest(request, OTHER)) continue;
      // What can't move money now may be able to at the Safe's next number.
      if (turn % 3 === 0 && this.hasSafe && turn < 12) {
        chain.executeOther(OTHER);
        continue;
      }
      if (!tx) break;
      chain.mine(tx);
    }
    const moves = chain.moves();
    // A request and the transaction that executes it are the same thing, from when the app made the first of them.
    const orderOf = ({ hash, request }: Move) =>
      this.issued.findIndex((one) => one.hash === request || one.hash === this.rootOf(hash));
    for (const wish of this.tokens.keys()) {
      const found = moves
        .filter((one) => one.wish === wish)
        .map((move) => ({ ...move, order: orderOf(move) }))
        .sort((a, b) => a.order - b.order);
      for (const [index, later] of found.entries()) {
        const runs = this.issued
          .filter(({ hash }) => hash === this.rootOf(later.hash) || hash === later.request)
          .map(({ run }) => run);
        for (const first of found.slice(0, index)) {
          const isAgreed = this.agreed.some(
            ({ from, run, wish: about, about: hashes }) =>
              about === wish &&
              from <= later.order &&
              (run === undefined || runs.includes(run)) &&
              (hashes.has(this.rootOf(first.hash)) ||
                (first.request !== undefined && hashes.has(first.request)) ||
                [...hashes].some((hash) => this.isInstead(hash, first.hash, wish))),
          );
          if (isAgreed) continue;
          this.problem(
            `w${wish} moved money twice, and nobody agreed: ${first.hash.slice(0, 8)} and ${later.hash.slice(0, 8)}`,
          );
        }
      }
    }
    const requestOf = (hash: Hex) => chain.requests.get(hash)?.transactionHash ?? hash;
    for (const { run, wish, hashes, said } of this.claims) {
      // An equal request of another run has the same hash, and what that run sent counts for that run.
      const isOthers = (hash: Hex) => this.issued.some((one) => one.hash === hash && one.run !== run);
      // So does the request itself when both runs made the very same one: the Safe executes it once.
      const isCountedElsewhere = (request: Hex | undefined) =>
        request !== undefined &&
        ([...this.counted].some((one) => one.startsWith(`${request}:`) && one !== `${request}:${run}`) ||
          isOthers(request));
      // Two runs sent the same at the same nonce, so one of the two could land. The app may say for which run.
      const find = (hash: Hex) => chain.everMined.get(hash) ?? chain.waiting.find((tx) => tx.hash === hash);
      const isSameElsewhere = (hash: Hex) => {
        const tx = find(hash);
        const isEqual = (one: Tx | undefined) =>
          one && tx && one.from === tx.from && one.nonce === tx.nonce && one.to === tx.to && one.data === tx.data;
        // Or one of them let the Safe do the same at its next number.
        const inner = (one: { to: Address; data: Hex; operation?: number } | undefined) => one && chain.innerOf(one);
        const isEqualForSafe = (one: Hex) => {
          const own = inner(chain.requests.get(hash) ?? tx);
          return own !== undefined && own === inner(chain.requests.get(one) ?? find(one));
        };
        // Or the other one never got an answer. It can be the one that landed, as far as anybody knows.
        const hasTwin = [...this.unanswered.values()].some(
          (one) => one !== run && this.wishesOf.get(one)?.wishes.includes(wish),
        );
        if (hasTwin) return true;
        return this.issued.some(
          (one) => one.run !== run && one.hash !== hash && (isEqual(find(one.hash)) || isEqualForSafe(one.hash)),
        );
      };
      const landed = hashes
        .map((hash) => ({ hash: requestOf(hash), request: requestOf(hash) === hash ? undefined : hash }))
        .filter(({ hash, request }) => !(request && isOthers(hash)) && !isSameElsewhere(hash))
        .find(({ hash, request }) =>
          moves.some(
            (one) =>
              one.hash === hash &&
              one.wish === wish &&
              (!request || one.request === request) &&
              !isCountedElsewhere(one.request),
          ),
        )?.hash;
      if (landed) this.problem(`${run}: ${said} about w${wish}, but ${landed.slice(0, 8)} moved it`);
    }
  }

  async tell() {
    const { random } = this;
    this.install();
    await this.open();
    for (let i = 0; i < 12; i++) {
      for (let j = random.below(3); j > 0; j--) this.happens();
      const stopped = [...this.runs.values()].filter(({ status }) => status === "paused" || status === "executing");
      const last = stopped.at(-1);
      if (last && random.chance(0.75)) await this.press(random.chance(0.8) ? last : random.pick(stopped));
      else await this.open();
      if (random.chance(0.05)) this.clearHistory();
      if (this.isMixed && random.chance(0.1)) await this.claimFromHistory();
      if (random.chance(0.6)) this.down.clear();
    }
    this.finish();
  }
}

afterEach(() => {
  room = Number.POSITIVE_INFINITY;
  localStorage.clear();
  forgetUnsavedSends();
  forgetUnsavedConsolidations();
  vi.useRealTimers();
});

describe("known cases", () => {
  const start = (script: Script) => {
    const story = new Story(1, script);
    story.install();
    vi.mocked(sleep).mockClear();
    const { chain } = story;
    const save = (id: string) => story.runs.get(id) as ConsolidationState;
    const said = (id: string, index = 0) => {
      const step = save(id).plan[index];
      return save(id).results[step.id]?.error?.code ?? step.error?.code ?? step.status;
    };
    let count = 0;
    /** A run for these wishes, each of which may move money once. */
    const run = async (kind: Kind, ...wishes: number[]) => {
      const id = `run-${++count}`;
      for (const wish of wishes) if (!story.tokens.has(wish)) story.tokens.set(wish, DAI);
      story.wishesOf.set(id, { kind, wishes });
      story.note(`new ${kind} ${id} for ${wishes}`);
      await story.execute(story.build(kind, wishes, id));
      return id;
    };
    const retry = (id: string, goOnAnyway = false) =>
      story.execute(withRetry(save(id)) as ConsolidationState, undefined, goOnAnyway ? answerOf(save(id)) : undefined);
    /** "Continue anyway" or "Send again anyway", by a person who knows of everything that was sent. */
    const goOn = async (id: string) => {
      const all = story.issued.map(({ hash }) => hash);
      for (const wish of story.wishesOf.get(id)?.wishes ?? []) story.agree(id, wish, all);
      await retry(id, true);
    };
    /** The main button when the same payment had arrived already. */
    const closeAsPaid = (id: string) => {
      const closed = withAlreadyPaid(save(id)) as ConsolidationState;
      story.save(closed);
      const paidBefore = closed.payment?.paidBefore ?? [];
      noteHeard(id, paidBefore, true, true);
      return closed;
    };
    const skip = (id: string) => story.execute(withSkip(save(id)) as ConsolidationState);
    const resume = (id: string) => story.execute(save(id));
    const moved = (wish: number) => chain.moves().filter((one) => one.wish === wish).length;
    /** Something else of the person's own uses the next nonce. */
    const spendNonce = () => chain.mine(chain.add({ from: YOU, nonce: chain.nonceOf(YOU), to: YOU, data: "0x" }));
    const will = (next: Partial<Will>) => {
      story.script = { ...script, will: next };
    };
    return { story, chain, save, said, run, retry, goOn, closeAsPaid, skip, resume, moved, spendNonce, will };
  };
  const PENDING = { mines: false };
  const onRequest = (story: Story, nth: number, will: Partial<Will>) => {
    let count = 0;
    const wrap =
      <T extends unknown[], R>(send: (...args: T) => Promise<R>) =>
      async (...args: T): Promise<R> => {
        const { script } = story;
        if (++count === nth) story.script = { ...(script as Script), will };
        try {
          return await send(...args);
        } finally {
          if (count === nth) story.script = script;
        }
      };
    story.sendTransaction = wrap(story.sendTransaction.bind(story));
    const wallet = story.wallet as unknown as { sendCalls: (request: never) => Promise<unknown> };
    wallet.sendCalls = wrap(wallet.sendCalls);
  };
  const errorOf = (state: ConsolidationState, index = 0) => {
    const step = state.plan[index];
    return state.results[step.id]?.error ?? step.error;
  };
  const ALL_KINDS = [
    [...SAFE_KINDS, ...MORE_KINDS.safe],
    [...WALLET_KINDS, ...MORE_KINDS.wallet],
    [...SMART_KINDS, ...MORE_KINDS.smart],
  ];
  const kindsOf = (kind: Kind) => ALL_KINDS.find((list) => list.includes(kind)) as Kind[];

  describe("a stuck step of its own", () => {
    const KINDS: Kind[] = ["swap", "safe-swap", "smart-swap", "pay", "safe-pay", "smart-pay"];
    test.each(KINDS)("%s: Check again never sends, however often", async (kind) => {
      const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      will({});
      for (let i = 0; i < 3; i++) {
        await retry("run-1");
        expect([said("run-1") === "success", story.asked]).toEqual([false, 1]);
      }
    });

    test.each<Kind>(["swap", "safe-swap"])(
      "%s: Send again anyway sends it once, and is no yes to the next",
      async (kind) => {
        const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
        await run(kind, 1);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        // The person rejects it in the wallet: then the same answer isn't taken from the memory.
        will({ rejects: true });
        story.agree("run-1", 1, story.issuedIn("run-1"));
        await retry("run-1", true);
        expect([said("run-1"), story.asked]).toEqual(["USER_REJECTED", 2]);
        will(PENDING);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
        await retry("run-1", true);
        expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 3]);
        will({});
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 3]);
      },
    );
  });

  describe("Send again anyway, when nobody can ever tell what became of the first try", () => {
    // R6-1 (mixed seed 91002762): the step's result still named the first try, and the rebuild took that for what
    // finished it. So the try that was set aside wasn't taken back after its entry in the list was damaged.
    const setAside = async (isDamaged: boolean, isCleared = false) => {
      const s = start({ kinds: SAFE_KINDS, will: { mines: false } });
      const { story, chain } = s;
      await s.run("safe-swap", 1);
      story.down.add("receipt");
      const two = await s.run("safe-swap", 1);
      await s.retry("run-1");
      story.reload();
      chain.setThreshold(2);
      await s.goOn(two);
      await s.goOn("run-1"); // run-1's first try is set aside here
      expect(s.save("run-1").plan[0].earlierTries).toHaveLength(1);
      if (isDamaged) {
        const value = JSON.parse(localStorage.getItem("octocash:sends") as string);
        expect(value.sends[0].runId).toBe("run-1");
        localStorage.setItem("octocash:sends", JSON.stringify({ ...value, sends: [null, ...value.sends.slice(1)] }));
        story.isDamaged = true;
        await s.retry(two);
        expect(s.said(two)).toBe("EARLIER_SENDS_UNREADABLE");
      }
      chain.executeOther(OTHER);
      chain.executeOther(OTHER);
      await s.goOn(two);
      if (isCleared) story.clearHistory();
      chain.setThreshold(1);
      story.down.add("service");
      story.down.delete("receipt");
      const asked = story.asked;
      const three = await s.run("safe-swap", 1);
      return { ...s, three, asked };
    };

    test.each([false, true])(
      "a try that was set aside, and whose entry was damaged, is still asked about (History cleared: %s)",
      async (isCleared) => {
        const s = await setAside(true, isCleared);
        expect([s.said(s.three), s.story.asked - s.asked]).toEqual(["EARLIER_SEND_OPEN", 0]);
        expect(errorOf(s.save(s.three))?.sends).toHaveLength(1);
        s.story.down.clear();
        s.story.finish();
        expect(s.moved(1)).toBe(1);
      },
    );

    test("without damage that try is the one question, as before", async () => {
      const s = await setAside(false);
      expect([s.said(s.three), s.story.asked - s.asked, errorOf(s.save(s.three))?.sends]).toEqual([
        "EARLIER_SEND_OPEN",
        0,
        [expect.stringContaining("")],
      ]);
    });

    test("a step that failed, and was sent again once, is no question for a later run after damage", async () => {
      const { story, chain, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: { fails: true } });
      await run("swap", 1);
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      chain.mineEmpty(400);
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      await run("swap", 1);
      await retry("run-2", true); // the yes to the damage
      expect([said("run-2"), moved(1)]).toEqual(["success", 2]);
    });

    const WILLS: Record<string, Partial<Will>> = {
      "the tab closed before it was sent": { mines: false, closes: true, neverSends: true },
      "the tab closed after it was sent": { mines: false, closes: true },
      "the wallet gave an unclear error": { breaks: true, mines: false },
      "no node ever showed it": { mines: false, isVisible: false },
    };
    const CASES: [Kind, string][] = [
      ...(["safe-swap", "safe-bridge", "safe-batch"] as Kind[]).flatMap((kind) =>
        Object.keys(WILLS).map((why): [Kind, string] => [kind, why]),
      ),
      ["swap", "no node ever showed it"],
      ["bridge", "no node ever showed it"],
    ];
    const begin = async (kind: Kind, why: string) => {
      const known = start({ kinds: kindsOf(kind), will: WILLS[why] });
      const { story, chain, run, resume, retry, said, spendNonce, will } = known;
      const wishes = countOf(kind) === 2 ? [1, 2] : [1];
      await run(kind, ...wishes);
      if (story.isClosed) story.reload();
      spendNonce();
      chain.mineEmpty(400);
      will({});
      await (said("run-1") === "executing" ? resume("run-1") : retry("run-1"));
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      return { ...known, wishes };
    };

    test.each(CASES)("%s: %s, and the nonce went to something else: it is sent, once", async (kind, why) => {
      const { story, goOn, said, moved, wishes } = await begin(kind, why);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
      story.finish();
      expect(wishes.map(moved)).toEqual(wishes.map(() => 1));
    });

    test.each<Kind>(["safe-swap", "swap", "bridge"])(
      "%s: the yes counts for one request, also after a reload",
      async (kind) => {
        const { story, goOn, resume, retry, said, will } = await begin(kind, "no node ever showed it");
        will({ closes: true, neverSends: true });
        await goOn("run-1");
        expect(story.asked).toBe(2);
        story.reload();
        will({});
        await resume("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
      },
    );

    const ENDS: Record<string, Partial<Will>> = {
      "is rejected": { rejects: true },
      fails: { fails: true },
      "is skipped": { rejects: true },
    };
    test.each(
      (["safe-swap", "safe-bridge", "swap", "bridge"] as Kind[]).flatMap((kind) =>
        Object.keys(ENDS).map((end) => [kind, end] as const),
      ),
    )(
      "%s: the second one %s: nothing says that the first wasn't sent, and it is told when it went through",
      async (kind, end) => {
        const known = start({ kinds: kindsOf(kind), will: { mines: false, isVisible: false } });
        const { story, chain, run, retry, goOn, skip, save, said, moved, spendNonce, will } = known;
        const outcome = () => runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id);
        await run(kind, 1);
        const [first] = chain.waiting;
        spendNonce();
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        will(ENDS[end]);
        await goOn("run-1");
        expect(story.asked).toBe(2);
        if (end === "is skipped") await skip("run-1");
        expect(save("run-1").plan[0].earlierTries).toHaveLength(1);
        expect(outcome()?.mayBeSent).toBe(true);
        // The network undoes what used the nonce, and the first one goes through after all.
        chain.undo(end === "fails" ? 2 : 1);
        expect(chain.mine(first)).toBe(true);
        will({});
        if (end === "is skipped") {
          await run(kind, 1);
          expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_LANDED", 2]);
        } else {
          await retry("run-1");
          expect([said("run-1"), story.asked]).toEqual(["success", 2]);
        }
        expect(moved(1)).toBe(1);
      },
    );

    test("two owners sign, and the second try is rejected: the same request is told when others execute it", async () => {
      const { story, chain, run, retry, goOn, save, said, moved, spendNonce, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: {},
      });
      await run("safe-swap", 1);
      const [request] = chain.requests.values();
      chain.sign(request, OTHER);
      will({ mines: false, isVisible: false });
      await retry("run-1");
      spendNonce();
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      will({ rejects: true });
      await goOn("run-1");
      // It is the request for the same number of the Safe, so only one of them can be executed.
      expect([said("run-1"), story.asked, chain.requests.size]).toEqual(["USER_REJECTED", 2, 1]);
      expect(runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id)?.mayBeSent).toBe(true);
      expect(chain.executeRequest(request, OTHER)).toBe(true);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked, moved(1)]).toEqual(["success", 2, 1]);
    });

    test("safe-swap: the tab closed after it was sent, and the memory is damaged: it is sent, once", async () => {
      const { story, run, resume, goOn, said, will } = start({ kinds: SAFE_KINDS, will: { closes: true } });
      await run("safe-swap", 1);
      localStorage.setItem("octocash:sends", "[]");
      story.forgotten();
      story.reload();
      will({});
      await resume("run-1");
      expect([said("run-1"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
      await goOn("run-1");
      // It went through, and nothing says any more for which run.
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    // Seed 60020889
    test("safe-swap: the memory is damaged, and the wallet's answer comes late: it is sent again, once", async () => {
      const { story, run, goOn, said, will } = start({ kinds: SAFE_KINDS, will: {} });
      localStorage.setItem("octocash:sends", "[]");
      story.forgotten();
      story.reload();
      await run("safe-swap", 1);
      expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
      will({ answersLate: true });
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      will({});
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    describe("a Safe whose tab closed, so that its first try has no hash", () => {
      const closed = async (kind: Kind = "safe-swap") => {
        const known = start({ kinds: SAFE_KINDS, will: { mines: false, closes: true } });
        await known.run(kind, 1);
        known.story.reload();
        const [first] = known.chain.waiting;
        known.spendNonce();
        known.will({});
        await known.resume("run-1");
        expect(known.story.asked).toBe(1);
        return { ...known, first };
      };

      test("it went through between the question and the answer: that is told, and nothing goes out", async () => {
        const { story, chain, goOn, save, said, moved, first } = await closed();
        story.undo(1);
        chain.mine(first);
        story.down.add("nonce"); // so only what the Safe executed tells it
        // The gate would stop the new one too, so this is asked here by itself.
        const step = { ...save("run-1").plan[0], sendAgain: ["any"] };
        const copy = structuredClone(save("run-1"));
        const looked = await settleProposal(step, step.execution as SafeStepExecution, copy, undefined, true);
        expect(looked).toEqual({ kind: "settled", hash: first.hash });
        await goOn("run-1");
        expect([said("run-1"), story.asked, moved(1)]).toEqual(["success", 1, 1]);
      });

      test("the Safe can't be read: nothing is set aside, and the question stays", async () => {
        const { story, goOn, save, said } = await closed();
        story.down.add("safe");
        await goOn("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        expect(save("run-1").plan[0].earlierTries).toBeUndefined();
      });

      test("something else used the Safe's number, for good: nothing says that the first try wasn't sent", async () => {
        const { chain, goOn, save, said, will } = await closed();
        chain.executeOther(OTHER);
        chain.mineEmpty(400);
        will({ rejects: true });
        await goOn("run-1");
        expect(said("run-1")).toBe("USER_REJECTED");
        expect(save("run-1").plan[0].earlierTries).toHaveLength(1);
        expect(runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id)?.mayBeSent).toBe(true);
      });

      test("a payment has its own way to send again, so its request isn't set aside here", async () => {
        const { save } = await closed("safe-pay");
        const step = { ...save("run-1").plan[0], sendAgain: ["any"] };
        const copy = structuredClone(save("run-1"));
        expect(await settleProposal(step, step.execution as SafeStepExecution, copy)).toEqual({ kind: "uncertain" });
      });
    });

    describe("a Safe's request was executed, and damage took whose it was", () => {
      const damaged = async () => {
        const known = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
        const { story, chain, run, retry, goOn, said } = known;
        await run("safe-swap", 1);
        const [request] = chain.requests.values();
        chain.sign(request, OTHER);
        expect(chain.executeRequest(request, OTHER)).toBe(true);
        localStorage.setItem("octocash:sends", "[]");
        story.forgotten();
        story.reload();
        await retry("run-1");
        expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
        await goOn("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["SEND_UNCERTAIN", 1]);
        return known;
      };

      test("with other owners: the yes makes a new request, after a question about what our wallet may have sent", async () => {
        const { chain, goOn, said } = await damaged();
        await goOn("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["SEND_UNCERTAIN", 1]);
        await goOn("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["SAFE_CONFIRMATION_TIMEOUT", 2]);
      });

      test("its record said that it was replaced: once it is set aside that isn't said any more", async () => {
        const { story, goOn, save } = await damaged();
        const recordOf = (state = save("run-1")) => Object.values(state.metadata?.safe?.proposals ?? {})[0];
        const state = structuredClone(save("run-1"));
        recordOf(state).outcome = "replaced";
        story.runs.set("run-1", state);
        await goOn("run-1");
        expect(save("run-1").plan[0].earlierTries).toHaveLength(1);
        expect(recordOf()).toMatchObject({ status: "superseded" });
        expect(recordOf().outcome).toBeUndefined();
      });

      test("only a request that was set aside, with a yes, is passed over on the way to the wallet", async () => {
        const { save } = await damaged();
        const [step] = save("run-1").plan;
        const record = Object.values(save("run-1").metadata?.safe?.proposals ?? {})[0];
        const look = (sendAgain: string[] | undefined, status: typeof record.status) =>
          safeExecutionHooks({ ...step, sendAgain }, save("run-1")).findExecution({ ...record, status });
        await expect(look(undefined, "superseded")).rejects.toThrow("Can't tell for which request");
        await expect(look(["any"], "proposed")).rejects.toThrow("Can't tell for which request");
        expect(await look(["any"], "superseded")).toEqual({ kind: "none" });
      });
    });

    /** The person speeds up what waits in their wallet, so it goes through under another hash. */
    const speedUp = (story: Story, found: Tx) => {
      const { from, nonce, to, data, value } = found;
      const tx = story.chain.add({ from, nonce, to, data, value });
      story.spedUp.set(tx.hash, story.rootOf(found.hash));
      for (const one of [...story.issued]) if (one.hash === found.hash) story.issued.push({ ...one, hash: tx.hash });
      story.chain.mine(tx);
      return tx.hash;
    };

    // Seed 60030245. A record of an earlier version doesn't say which of two payments it was.
    test("two payments: the first goes through after it was sent again, and the second still has to go out", async () => {
      const { story, chain, run, retry, goOn, save, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      story.tokens.set(2, USDC);
      await run("multi", 1, 2);
      await retry("run-1");
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      const sends = stored.sends.map(({ part: _, ...send }: OpenSend) => send);
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends }));
      story.reload();
      speedUp(story, chain.waiting[0]);
      will({});
      await goOn("run-1");
      // What is left has its own yes.
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await goOn("run-1");
      expect([said("run-1"), save("run-1").status, moved(1), moved(2)]).toEqual(["success", "completed", 1, 1]);
    });

    // Seed 60130338
    test("two deposits are done and undone, and the memory of the first is damaged: the question names it", async () => {
      const { story, chain, run, retry, goOn, save, said, will } = start({ kinds: WALLET_KINDS, will: {} });
      onRequest(story, 2, PENDING);
      await run("gas", 1, 2);
      await retry("run-1");
      will(PENDING);
      await goOn("run-1");
      await retry("run-1");
      speedUp(story, chain.waiting[0]);
      await goOn("run-1");
      for (let i = 0; i < 3 && said("run-1") !== "success"; i++) await retry("run-1");
      expect(said("run-1")).toBe("success");
      const first = save("run-1").results[save("run-1").plan[0].id].transactionHash as Hex;
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      const sends = stored.sends.filter(({ hashes }: OpenSend) => !hashes.includes(first));
      expect([stored.sends.length - sends.length, sends.length > 0]).toEqual([1, true]);
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends: [null, ...sends] }));
      story.forgotten();
      story.reload();
      story.undo(4);
      await run("gas", 1, 2);
      await goOn("run-2");
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      const named = errorOf(save("run-2"))?.sends?.flatMap((id) => story.behind(id).map(({ hash }) => hash));
      expect(named).toContain(first);
    });

    test("a receipt can't be read: nothing is set aside, and the question stays", async () => {
      const { story, run, retry, goOn, save, said, spendNonce } = start({
        kinds: WALLET_KINDS,
        will: { mines: false, isVisible: false },
      });
      await run("swap", 1);
      spendNonce();
      await retry("run-1");
      story.down.add("receipt");
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      expect(save("run-1").plan[0].earlierTries).toBeUndefined();
    });

    test("two payments: one is set aside, and the new one takes the nonce of the other, which is still free", async () => {
      const { story, chain, run, retry, goOn, spendNonce } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { mines: false, isVisible: false });
      await run("multi", 1, 2);
      const [second] = chain.waiting;
      story.undo(1);
      for (const tx of chain.waiting) tx.isVisible = false;
      spendNonce();
      await retry("run-1");
      for (let i = 0; i < 3 && story.asked === 2; i++) await goOn("run-1");
      expect(story.asked).toBeGreaterThan(2);
      expect(chain.mine(second)).toBe(false);
    });

    // Seed 36011105
    test.each<Kind>(["safe-swap", "swap"])(
      "%s: another run saw that it is over: it isn't remembered or asked about",
      async (kind) => {
        const { story, chain, run, retry, goOn, save, said, spendNonce, will } = start({
          kinds: kindsOf(kind),
          will: { mines: false, isVisible: false },
        });
        await run(kind, 1);
        spendNonce();
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        chain.mineEmpty(10);
        retireSends(({ runId }) => runId === "run-1");
        will({});
        await goOn("run-1");
        expect([said("run-1"), story.asked]).toEqual(["success", 2]);
        expect(save("run-1").plan[0].earlierTries).toBeUndefined();
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 3]);
      },
    );

    test("others execute it together with another request: only its own money counts", async () => {
      const { story, chain, run, retry, goOn, save, said, spendNonce, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: {},
      });
      for (const wish of [1, 2]) {
        const id = await run("safe-swap", wish);
        if (said(id) === "EARLIER_SEND_OPEN") await retry(id, true);
      }
      const requests = [...chain.requests.values()].sort((a, b) => a.nonce - b.nonce);
      for (const request of requests) chain.sign(request, OTHER);
      will({ mines: false, isVisible: false });
      await retry("run-1");
      await goOn("run-1"); // it asks about the other run first
      expect(story.asked).toBe(1);
      const [tx] = chain.waiting;
      spendNonce();
      await retry("run-1");
      will({});
      // The first try was set aside, and the new one has another request, as with another quote.
      const state = structuredClone(save("run-1"));
      const record = Object.values(state.metadata?.safe?.proposals ?? {})[0];
      expect(chain.requests.get(record.safeTxHash)).toBe(requests[0]);
      record.safeTxHash = `0x${"77".repeat(32)}`;
      const sends = allSends().flatMap(({ id, runId, isPosted }) => (runId === "run-1" && !isPosted ? [id] : []));
      expect(sends).toHaveLength(1);
      const first = { at: Date.now(), hashes: [tx.hash], sameNonce: false, isListed: true as const, sends };
      state.plan[0] = { ...state.plan[0], attempt: undefined, transactionHash: undefined, earlierTries: [first] };
      story.runs.set("run-1", state);
      expect(chain.executeTogether(requests, OTHER)).not.toBeNull();
      chain.mineEmpty(10);
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      const { plan, results } = save("run-1");
      expect(results[plan[0].id].actualOutput?.amount).toBe(900n);
    });

    test("two deposits: the step notes which one it set aside", async () => {
      const { story, run, retry, goOn, save, spendNonce } = start({ kinds: WALLET_KINDS, will: {} });
      onRequest(story, 2, { mines: false, isVisible: false });
      await run("gas", 1, 2);
      spendNonce();
      await retry("run-1");
      await goOn("run-1");
      expect(save("run-1").plan[0].earlierTries).toMatchObject([{ item: 1 }]);
    });

    // Seed 60034238
    test("there is no room for the list: the step doesn't say that its first try is on it", async () => {
      const { story, run, retry, save, said, spendNonce, goOn } = start({
        kinds: WALLET_KINDS,
        will: { mines: false, isVisible: false },
      });
      await run("swap", 1);
      spendNonce();
      await retry("run-1");
      localStorage.setItem(
        "octocash:consolidations",
        asBefore(localStorage.getItem("octocash:consolidations") as string),
      );
      localStorage.removeItem("octocash:sends");
      story.reload();
      story.show(["run-1"]);
      isTooMuch = (key) => key === "octocash:sends";
      await retry("run-1");
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["RUN_NOT_SAVED", 1]);
      expect(save("run-1").plan[0].earlierTries?.some(({ isListed }) => isListed)).not.toBe(true);
    });

    // Seeds 53002074 and 53004259: what used the Safe's number shows that its request is over, and says nothing about
    // the transaction that nobody can find.
    test.each<Kind>(["safe-swap", "safe-batch"])(
      "%s: another wallet sends from now on, and the Safe's number is used: nothing says that the first wasn't sent",
      async (kind) => {
        const { story, chain, run, retry, goOn, skip, save, said, will } = start({
          kinds: SAFE_KINDS,
          will: { mines: false, isVisible: false },
        });
        await run(kind, ...(countOf(kind) === 2 ? [1, 2] : [1]));
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        const sayUnsure = () => {
          const { steps } = runOutcome(save("run-1"));
          const said = save("run-1").plan.map(({ id }) => steps.get(id)?.mayBeSent);
          expect(said).toEqual(said.map(() => true));
          const entry = toHistoryEntry(save("run-1"), { connected: [YOU], isRunning: () => false });
          expect(entry?.statusLine).not.toMatch(/nothing|wasn't|not sent/i);
        };
        const state = structuredClone(save("run-1"));
        for (const { execution } of state.plan) if (execution?.via === "safe") execution.executorAddress = SECOND;
        story.save(state);
        chain.executeOther(OTHER);
        will({ rejects: true });
        for (let i = 0; i < 2; i++) {
          await goOn("run-1");
          // The owner signs first, for the other wallet to send.
          expect(said("run-1")).toBe("USER_REJECTED");
          sayUnsure();
          await retry("run-1"); // that yes was for one request
          expect(said("run-1")).toBe("SEND_UNCERTAIN");
          sayUnsure();
        }
        await skip("run-1");
        sayUnsure();
      },
    );

    // As before this: the same question, and what was asked of the wallet.
    test.each<[Kind, string, number]>([
      ["pay", "PAYMENT_UNCERTAIN", 1],
      ["safe-pay", "TIMEOUT", 2],
      ["smart-pay", "BUNDLE_NOT_CONFIRMED", 1],
      ["smart-swap", "BUNDLE_NOT_CONFIRMED", 1],
    ])("%s: a payment or a smart wallet keeps nothing on the step", async (kind, code, asked) => {
      const { run, retry, goOn, save, said, story } = start({
        kinds: kindsOf(kind),
        will: { mines: false, isVisible: false },
      });
      await run(kind, 1);
      await retry("run-1");
      await goOn("run-1");
      expect([kind, said("run-1"), story.asked]).toEqual([kind, code, asked]);
      expect(save("run-1").plan.map(({ earlierTries }) => earlierTries)).toEqual(
        save("run-1").plan.map(() => undefined),
      );
    });
  });

  describe("the same payment on another network", () => {
    const PAIRS: [Kind, Kind][] = [
      ["pay", "far-pay"],
      ["far-pay", "pay"],
      ["far-pay", "safe-pay"],
      ["safe-pay", "far-pay"],
      ["smart-pay", "far-pay"],
      ["pay", "smart-far-pay"],
    ];
    const begin = (first: Kind, second: Kind, will: Partial<Will>, threshold?: number) =>
      start({ kinds: [first, second], threshold, will });
    const networkOf = (kind: Kind) => (kind.includes("far") ? "Base" : "Ethereum");

    test.each(PAIRS)("%s waits, then %s: it asks first, and names the network", async (first, second) => {
      const { story, save, run, retry, said, moved, will } = begin(first, second, PENDING);
      await run(first, 1);
      will({});
      await run(second, 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      const error = errorOf(save("run-2"));
      expect(error?.title).toBe("The same payment may still go through");
      expect(error?.message).toContain(`to the same address on ${networkOf(first)} before`);
      story.agree("run-2", 1, story.issuedIn("run-1"));
      await retry("run-2", true);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
      story.finish();
      expect(moved(1)).toBe(2); // the person chose that
    });

    test.each(PAIRS)("%s went through after all, then %s: it was paid already", async (first, second) => {
      const { story, chain, save, run, closeAsPaid, said, moved, will } = begin(first, second, PENDING);
      await run(first, 1);
      const [tx] = chain.waiting;
      if (tx.bundle) chain.mineBundle(tx);
      else chain.mine(tx);
      will({});
      await run(second, 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_LANDED", 1]);
      expect(errorOf(save("run-2"))?.paidBefore).toMatchObject([
        { hash: tx.hash, chainId: first.includes("far") ? FAR_CHAIN : CHAIN },
      ]);
      closeAsPaid("run-2");
      expect(moved(1)).toBe(1);
    });

    test("a request that waits for signatures is named with its network", async () => {
      const { story, save, run, said } = begin("safe-pay", "far-pay", {}, 2);
      await run("safe-pay", 1);
      await run("far-pay", 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 0]);
      expect(errorOf(save("run-2"))?.message).toContain("to the same address on Ethereum.");
    });

    test.each<[Kind, Kind]>([
      ["far-pay", "pay"],
      ["pay", "far-pay"],
    ])("%s was done, and the network undid it: %s asks", async (first, second) => {
      const { story, chain, run, said } = begin(first, second, {});
      await run(first, 1);
      expect(said("run-1")).toBe("success");
      story.undo(chain.lag);
      await run(second, 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
    });

    test.each<[string, Kind, number, Partial<Will>]>([
      ["it arrived, as the page of the first run said", "far-pay", 1, {}],
      ["another amount waits", "far-pay", 2, PENDING],
      ["something else waits that spends the same token there", "bridge", 2, PENDING],
    ])("no question when %s", async (_name, first, wish, then) => {
      const { story, run, said, will } = begin(first, "pay", then);
      const [second, other] = first === "bridge" ? (["far-pay", first] as const) : (["pay", first] as const);
      await run(other, wish);
      will({});
      await run(second, 1);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
    });

    test("the same Safe on two networks: the same number on each doesn't exclude the other", async () => {
      const { story, run, said, will } = begin("safe-pay", "safe-pay", PENDING);
      await run("safe-pay", 1);
      // As if that had been on the other network.
      const raw = localStorage.getItem("octocash:sends") as string;
      const value = JSON.parse(raw.replaceAll(USDC, FAR_USDC));
      for (const one of value.sends) one.chainId = FAR_CHAIN;
      story.clearHistory();
      localStorage.setItem("octocash:sends", JSON.stringify(value));
      story.reload();
      will({});
      await run("safe-pay", 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
    });

    test("the wallet is still on the other network: no question about a nonce that it has there", async () => {
      const { story, chain, run, retry, said } = start({
        kinds: ["swap", "bridge", "smart-far-pay"],
        will: {},
      });
      await run("swap", 1);
      story.undo(chain.lag);
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      chain.mine(chain.waiting[0]);
      await retry("run-2");
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      await run("smart-far-pay", 2);
      // On Base the next nonce is still the one that the first swap had here.
      await run("bridge", 3);
      expect(said("run-4")).toBe("success");
    });

    test("only what the app lists as the same token counts as that", () => {
      const weth = "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619" as Address;
      expect(isSameToken(1, USDC, FAR_CHAIN, FAR_USDC)).toBe(true);
      expect(isSameToken(1, USDC, FAR_CHAIN, FAR_USDC.toLowerCase() as Address)).toBe(true);
      expect(isSameToken(1, zeroAddress, 137, weth)).toBe(true);
      // POL is the native coin of Polygon, and xDAI that of Gnosis.
      expect(isSameToken(1, zeroAddress, 137, zeroAddress)).toBe(false);
      expect(isSameToken(1, zeroAddress, 100, zeroAddress)).toBe(false);
      expect(isSameToken(1, DAI, FAR_CHAIN, DAI)).toBe(false);
      expect(isSameToken(1, DAI, 1, DAI)).toBe(true);
      expect(isSameToken(1, USDC, 1, DAI)).toBe(false);
    });
  });

  describe("a skipped step whose transaction can still go through", () => {
    test.each<Kind>(["safe-swap", "swap", "safe-pay", "pay"])("%s: a new run takes its nonce", async (kind) => {
      const { story, run, goOn, said, moved, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      will({});
      await run(kind, 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await goOn("run-2");
      expect(said("run-2")).toBe("success");
      expect(story.asked).toBe(2);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test.each<Kind>(["safe-swap", "swap"])("%s: also after Skip and Clear history", async (kind) => {
      const { story, run, goOn, skip, said, moved, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      await skip("run-1");
      story.clearHistory();
      will({});
      await run(kind, 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await goOn("run-2");
      expect(said("run-2")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test.each<Kind>(["safe-two", "two-swaps"])("%s: the next step takes its nonce", async (kind) => {
      const { story, run, goOn, skip, said, moved, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1, 2);
      will({});
      await skip("run-1");
      expect(said("run-1", 1)).toBe("EARLIER_SEND_OPEN");
      await goOn("run-1");
      expect(said("run-1", 1)).toBe("success");
      story.finish();
      expect([moved(1), moved(2)]).toEqual([0, 1]);
    });

    test("a smart wallet's can't be replaced: it asks once, and the person can go on", async () => {
      const { story, chain, run, skip, retry, said, will } = start({ kinds: SMART_KINDS, will: PENDING });
      await run("smart-swap", 1);
      await skip("run-1");
      will({});
      await run("smart-swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await retry("run-2"); // Check again
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      expect(story.asked).toBe(1);
      expect(chain.moves()).toEqual([]);
      story.agree(
        undefined,
        1,
        story.issued.map(({ hash }) => hash),
      );
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      expect(story.asked).toBe(2);
    });

    test.each<Kind>(["safe-swap", "swap", "smart-swap"])("%s: it went through after all", async (kind) => {
      const { story, chain, run, skip, retry, goOn, said, moved, will } = start({
        kinds: kindsOf(kind),
        will: PENDING,
      });
      await run(kind, 1);
      await skip("run-1");
      const [tx] = chain.waiting;
      if (tx.bundle) chain.mineBundle(tx);
      else chain.mine(tx);
      will({});
      await run(kind, 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(story.asked).toBe(1);
      // Check again only says it once more.
      await retry("run-2");
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_LANDED", 1]);
      await goOn("run-2");
      expect(said("run-2")).toBe("success");
      expect(moved(1)).toBe(2);
    });

    test("it went through after all: every run from before that is told, and a later one isn't", async () => {
      const { story, chain, run, skip, retry, goOn, said, will } = start({
        kinds: WALLET_KINDS,
        will: { rejects: true },
      });
      await run("swap", 1); // refused, and left for later
      will(PENDING);
      await run("swap", 1);
      await skip("run-2");
      chain.mine(chain.waiting[0]);
      will({});
      await run("swap", 2);
      expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
      await goOn("run-3");
      expect(said("run-3")).toBe("success");
      const { asked } = story;
      await retry("run-1");
      expect(said("run-1")).toBe("EARLIER_SEND_LANDED");
      expect(story.asked).toBe(asked);
      chain.mineEmpty(5);
      await run("swap", 3);
      expect(said("run-4")).toBe("success");
      // By now it counts for good, so nobody has to look at it again.
      expect(openSends()).toMatchObject([{ runId: "run-2", isLanded: true }]);
    });

    test("it went through, and the network undid that: it still counts", async () => {
      const { story, chain, run, skip, retry, goOn, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await skip("run-1");
      chain.mine(chain.waiting[0]);
      will({});
      await run("swap", 2);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      chain.undo(1);
      await retry("run-2");
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await goOn("run-2"); // takes the nonce that is free again
      expect(said("run-2")).toBe("success");
      story.finish();
      expect([moved(1), moved(2)]).toEqual([0, 1]);
    });

    test("a payment in other tokens after a skipped swap goes behind it: neither is cancelled", async () => {
      const { story, chain, run, skip, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await skip("run-1");
      will({});
      await run("pay", 2);
      expect(said("run-2")).toBe("TIMEOUT"); // the first one still keeps it waiting
      expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 6]);
      story.finish();
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });

    test("a Safe that needs the others can't replace it: the request isn't posted", async () => {
      const { story, chain, run, skip, said, will } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-swap", 1);
      await skip("run-1");
      chain.setThreshold(2);
      will({});
      await run("safe-swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      expect(chain.requests.size).toBe(0);
      expect(story.asked).toBe(1);
    });
  });

  describe("a Safe's payment that others executed", () => {
    test("the same payment in a new run is told about it, and only goes out on purpose", async () => {
      const { story, chain, run, retry, said } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      const [request] = chain.requests.values();
      chain.sign(request, SECOND);
      expect(chain.executeRequest(request, OTHER)).toBe(true);
      await run("safe-pay", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(chain.requests.size).toBe(1);
      story.agree(
        undefined,
        1,
        story.issued.map(({ hash }) => hash),
      );
      await retry("run-2");
      expect(chain.requests.size).toBe(1);
      await retry("run-2", true);
      expect(chain.requests.size).toBe(2);
    });

    test("another payment, or a swap, isn't held up", async () => {
      const { chain, run } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      const [request] = chain.requests.values();
      chain.sign(request, SECOND);
      chain.executeRequest(request, OTHER);
      await run("safe-pay", 2);
      await run("safe-swap", 3);
      expect(chain.requests.size).toBe(3);
    });
  });

  describe("Send again", () => {
    test("asks the wallet to take the nonce of the first try", async () => {
      const { story, save, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      await retry("run-1"); // it looks first, and can't tell
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      will({});
      await story.sendAgain(save("run-1"), 1);
      expect(said("run-1")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });
  });

  test("another owner executes the same request, and the first one's own transaction is still good at the next number", async () => {
    const { story, chain, save, run, retry, goOn, said, moved, will } = start({ kinds: SAFE_KINDS, will: PENDING });
    await run("safe-pay", 1);
    const [first] = chain.waiting;
    for (const { execution } of save("run-1").plan) {
      if (execution?.via === "safe") execution.executorAddress = SECOND;
    }
    will({});
    await retry("run-1");
    await story.sendAgain(save("run-1"), 1);
    expect([said("run-1"), moved(1), chain.waiting]).toEqual(["success", 1, [first]]);
    story.agree("run-2", 1, [save("run-1").results.w1.transactionHash as Hex]);
    await run("safe-pay", 1);
    expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
    await goOn("run-2");
    // Two on purpose. What still waits can't come on top of those: the new one took its nonce.
    expect([said("run-2"), chain.nonceOf(YOU)]).toEqual(["success", 6]);
    story.finish();
    expect(moved(1)).toBe(2);
  });

  test("what one owner of a Safe sent at nonce 5 says nothing about the nonce 5 of another", async () => {
    const { run, save } = start({ kinds: SAFE_KINDS, will: { ...PENDING, closes: true } });
    await run("safe-swap", 1);
    expect(allSends().map(({ wallet, nonce }) => [wallet, nonce])).toEqual([[YOU, 5]]);
    // As an earlier version saved it, after the other owner was asked.
    const state = structuredClone(save("run-1"));
    const record = state.metadata?.safe?.proposals?.["batch-0"];
    if (record) record.executor = SECOND;
    for (const { execution } of state.plan) if (execution?.via === "safe") execution.executorAddress = SECOND;
    importOldSends([state], true);
    expect(allSends().map(({ wallet, nonce }) => [wallet, nonce])).toEqual([
      [YOU, 5],
      [SECOND, 5],
    ]);
  });

  test("a Safe that another wallet sends for now can't replace what the first one sent", async () => {
    const { story, chain, save, run, skip, retry, said, moved, will } = start({
      kinds: SAFE_KINDS,
      will: PENDING,
    });
    await run("safe-swap", 1);
    await skip("run-1");
    will({});
    await run("safe-swap", 1);
    expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
    for (const { execution } of save("run-2").plan) {
      if (execution?.via === "safe") execution.executorAddress = SECOND;
    }
    const before = chain.nonceOf(SECOND);
    await retry("run-2");
    expect([said("run-2"), chain.nonceOf(SECOND)]).toEqual(["EARLIER_SEND_OPEN", before]);
    story.finish();
    expect(moved(1)).toBe(1);
  });

  describe("the network says that the nonce was used already", () => {
    test.each<Kind>(["swap", "pay", "safe-swap"])(
      "%s: by this very transaction, so it isn't sent twice",
      async (kind) => {
        const { story, run, retry, said, moved, will } = start({ kinds: kindsOf(kind), will: { answersLate: true } });
        await run(kind, 1);
        expect(story.asked).toBe(1);
        // A Safe's number shows it at once.
        const stops = { swap: "SEND_UNCERTAIN", pay: "PAYMENT_UNCERTAIN" };
        expect(said("run-1")).toBe(stops[kind as keyof typeof stops] ?? "success");
        will({});
        if (kind in stops) await retry("run-1");
        expect(said("run-1")).toBe("success");
        expect([story.asked, moved(1)]).toEqual([1, 1]);
      },
    );

    test("by something else: it goes out at the next one, without a question", async () => {
      const { story, run, said, moved, spendNonce } = start({ kinds: WALLET_KINDS, will: {} });
      const send = story.sendTransaction.bind(story);
      vi.spyOn(story, "sendTransaction").mockImplementationOnce((request) => {
        spendNonce(); // while the wallet was asking
        return send(request);
      });
      await run("swap", 1);
      expect([story.asked, said("run-1"), moved(1)]).toEqual([2, "success", 1]);
      expect(sleep).toHaveBeenCalled(); // until that counts for good
    });

    test.each<[Kind, string, boolean, boolean]>([
      ["swap", "known for that", true, true],
      ["pay", "known for that", true, true],
      ["swap", "and the answer shows it", false, false],
      ["pay", "and the answer shows it", false, false],
      ["swap", "and nothing shows it", false, true],
      ["pay", "and nothing shows it", false, true],
    ])("%s: the wallet chose its own nonce, %s: it isn't sent twice", async (kind, _what, isKnown, hidesNonce) => {
      const will = { answersLate: true, hidesNonce };
      const { story, chain, run, retry, said, moved, ...rest } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will,
      });
      if (isKnown) noteOwnNonces(YOU);
      // The node doesn't show it, so the app asks for its nonce. It is mined there, and ours at the next one.
      chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run(kind, 1);
      expect([story.asked, moved(1)]).toEqual([1, 1]);
      expect(said("run-1")).toBe(kind === "pay" ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN");
      expect(usesOwnNonces(YOU)).toBe(isKnown || !hidesNonce);
      rest.will({});
      await retry("run-1");
      expect([story.asked, said("run-1")]).toEqual([1, kind === "pay" ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN"]);
    });

    test.each([true, false])(
      "also while it should replace an earlier one (the answer hides it: %s)",
      async (hidesNonce) => {
        const { story, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          ignoresNonce: true,
          will: PENDING,
        });
        await run("pay", 1);
        will({ answersLate: true, hidesNonce });
        await run("pay", 2);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        await retry("run-2", true); // asked for the nonce of the first one, and both were mined
        expect([story.asked, moved(2)]).toEqual([2, 1]);
        will({});
        await retry("run-2");
        await retry("run-2");
        expect([story.asked, said("run-2"), moved(2)]).toEqual([2, "PAYMENT_UNCERTAIN", 1]);
      },
    );

    test.each<Kind>(["pay", "swap", "safe-pay", "safe-swap"])(
      "%s: what is mined at the nonce of two counts for the first, and the other can still wait",
      async (kind) => {
        const { story, chain, run, resume, said, moved, will } = start({
          kinds: kindsOf(kind),
          will: { mines: false, isVisible: false },
        });
        await run(kind, 1);
        const [first] = chain.waiting;
        await run(kind, 1);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        // Asked to replace the first one, and the wallet puts it beside that.
        story.ignoresNonce = true;
        story.script = {
          kinds: kindsOf(kind),
          will: { closes: true, mines: false, isVisible: false },
        };
        await story.execute(withRetry(story.runs.get("run-2") as ConsolidationState) as ConsolidationState, undefined, {
          ...(answerOf(story.runs.get("run-2") as ConsolidationState) as GoOnAnyway),
        });
        expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 6]);
        will({});
        const { from, to, data, nonce } = first;
        chain.mine(chain.add({ from, to, data, nonce })); // sped up in the wallet
        await resume("run-2");
        expect(said("run-2")).not.toBe("success");
        expect([story.asked, moved(1)]).toEqual([2, 1]);
      },
    );

    test.each<Kind>(["safe-pay", "safe-swap"])(
      "%s: its request is the one that an undone run was done by: it isn't sent a second time",
      async (kind) => {
        const late = { answersLate: true, hidesNonce: false };
        const { story, run, said, moved, spendNonce } = start({ kinds: SAFE_KINDS, will: late });
        await run(kind, 1);
        expect(said("run-1")).toBe("success");
        story.undo(1);
        spendNonce(); // so that one is over, and the Safe is at the same number again
        await run(kind, 1);
        expect([story.asked, moved(1)]).toEqual([2, 1]);
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test.each<Kind>(["swap", "pay"])("%s: by something else, but the network undoes that", async (kind) => {
      const { story, chain, run, retry, said, moved, will } = start({
        kinds: WALLET_KINDS,
        will: { losesNonce: true },
      });
      vi.mocked(sleep).mockImplementationOnce(async () => {
        const ours = chain.waiting[0];
        chain.undo(1);
        chain.mine(ours);
      });
      await run(kind, 1);
      will({});
      await retry("run-1");
      story.finish();
      expect([story.asked, said("run-1"), moved(1)]).toEqual([1, "success", 1]);
    });

    test("by something else, and that takes long to count for good: the run stops, and Retry goes on waiting", async () => {
      const { story, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: { losesNonce: true } });
      vi.mocked(sleep).mockImplementation(async () => {});
      await run("pay", 1);
      expect([story.asked, said("run-1")]).toEqual([1, "PAYMENT_UNCERTAIN"]);
      expect(vi.mocked(sleep).mock.calls.length).toBeLessThanOrEqual(10); // a minute: what it would send gets old
      will({});
      vi.mocked(sleep).mockImplementation(async () => story.chain.mineEmpty());
      await retry("run-1");
      expect([story.asked, said("run-1"), moved(1)]).toEqual([2, "success", 1]);
    });
  });

  describe("two equal payments: one transaction counts for one of them", () => {
    const equal = {
      from: YOU,
      to: USDC,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [RECEIVER, 1001n] }),
    };
    /** A send whose nonce nobody is sure of: the wallet refused it without saying which one it had. */
    const unsure = async () => {
      const started = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING });
      started.chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      vi.spyOn(started.story, "sendTransaction").mockImplementationOnce(async (request) => {
        const { from, to, data } = { from: request.account, to: request.to, data: request.data as Hex };
        expect({ from, to, data }).toEqual(equal);
        started.story.askedIn.add(started.story.now);
        started.chain.add({ from, to, data, nonce: 6 });
        throw new Error("nonce too low");
      });
      await started.run("pay", 1);
      expect(openSends()).toMatchObject([{ nonce: 5, isNonceUnsure: true }]);
      // The other one never got to the network.
      started.chain.waiting = started.chain.waiting.filter(({ nonce }) => nonce !== 5);
      return started;
    };

    test("an equal one failed at the nonce we asked for, and ours can still go through", async () => {
      const { story, chain, retry, said, moved, will } = await unsure();
      const { hash } = chain.add({ ...equal, nonce: 5 });
      chain.breakNext();
      chain.mine(chain.waiting.find((tx) => tx.hash === hash) as Tx);
      expect(chain.mined(hash)?.tx.status).toBe("reverted");
      chain.mineEmpty(10);
      will({});
      await retry("run-1");
      expect([story.asked, said("run-1")]).toEqual([0, "PAYMENT_UNCERTAIN"]);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("an equal one of another run went through at the nonce we asked for, and ours can still", async () => {
      const { chain, save, story, retry, said } = await unsure();
      const { hash } = chain.add({ ...equal, nonce: 5 });
      chain.mine(chain.waiting.find((tx) => tx.hash === hash) as Tx);
      const other = save("run-1");
      const step = { ...other.plan[0], status: "success" as const, attempt: undefined, transactionHash: hash };
      story.save({ ...other, id: "run-9", plan: [step], status: "completed" });
      story.now = "run-1";
      await retry("run-1");
      expect([story.asked, said("run-1")]).toEqual([0, "PAYMENT_UNCERTAIN"]);
    });

    test.each([false, true])(
      "both asked for the same nonce, and neither got an answer (History cleared: %s)",
      async (isCleared) => {
        const { story, chain, run, resume, goOn, said, moved, will } = start({
          kinds: WALLET_KINDS,
          will: { mines: false, closes: true, isVisible: false },
        });
        await run("pay", 1);
        await run("pay", 1);
        await goOn("run-2");
        expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 5]);
        chain.mine(chain.waiting[1]);
        chain.mineEmpty(10);
        will({});
        await resume("run-2");
        // Nobody can tell which of the two it was, so it asks.
        expect(said("run-2")).toBe("PAYMENT_UNCERTAIN");
        if (isCleared) {
          const first = story.runs.get("run-1") as ConsolidationState;
          story.clearHistory();
          story.save(first);
        }
        await resume("run-1");
        expect([said("run-1"), story.asked, moved(1)]).toEqual(["success", 2, 1]); // it counts for one of them
      },
    );

    test("the same request of a Safe, whose run is done and was cleared from History", async () => {
      const { story, run, retry, said, moved, will } = start({ kinds: SAFE_KINDS, will: { rejects: true } });
      await run("safe-pay", 1);
      will({});
      await run("safe-pay", 1);
      expect(said("run-2")).toBe("success");
      const first = story.runs.get("run-1") as ConsolidationState;
      story.clearHistory();
      story.save(first);
      await retry("run-1");
      if (said("run-1") !== "success") await story.execute(withRetry(story.runs.get("run-1") as never) as never);
      const hashes = ["run-1", "run-2"].map((id) => story.runs.get(id)?.results.w1?.transactionHash);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(said("run-1") === "success" ? 2 : 1).toBe(moved(1));
    });

    test("the same for a Safe", async () => {
      const { story, chain, run, resume, retry, goOn, said, moved, will } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-pay", 1);
      await run("safe-pay", 1);
      await goOn("run-2");
      chain.mine(chain.waiting[1]);
      chain.mineEmpty(10);
      will({});
      await retry("run-2");
      expect(said("run-2")).toBe("success");
      await retry("run-1");
      if (said("run-1") !== "success") await resume("run-1");
      const hashes = ["run-1", "run-2"].map((id) => story.runs.get(id)?.results.w1?.transactionHash);
      expect([said("run-1"), hashes[0] === hashes[1] && said("run-1") === "success"]).not.toEqual(["success", true]);
      story.finish();
      expect(moved(1)).toBeLessThanOrEqual(2);
    });
  });

  test("an approval replaced the first swap, and the network undoes it for that swap", async () => {
    const script = { kinds: WALLET_KINDS, will: PENDING };
    const { story, chain, run, retry, goOn, said, moved } = start(script);
    await run("swap", 1);
    const [swap] = chain.waiting;
    story.script = { ...script, approves: true, will: {} };
    vi.mocked(sleep).mockImplementationOnce(async () => {
      chain.undo(4);
      expect(chain.mine(swap)).toBe(true);
      chain.mineEmpty(10);
    });
    await retry("run-1"); // only looks
    await goOn("run-1");
    expect([story.asked, said("run-1")]).toEqual([2, "SEND_UNCERTAIN"]);
    story.finish();
    expect(moved(1)).toBe(1);
  });

  describe("one transaction that executes several requests of a Safe", () => {
    const together = async (wishes: number[], kind: Kind = "safe-pay", isFinal = true) => {
      const started = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      const { chain, run, retry, said } = started;
      for (const wish of wishes) {
        const id = await run(kind, wish);
        // It asks first when the other one spends the same.
        if (said(id) === "EARLIER_SEND_OPEN") await retry(id, true);
      }
      const requests = [...chain.requests.values()].sort((a, b) => a.nonce - b.nonce);
      expect(requests.map(({ nonce }) => nonce)).toEqual([7, 8]);
      for (const request of requests) chain.sign(request, OTHER);
      const tx = chain.executeTogether(requests, OTHER, !isFinal) as Tx;
      if (isFinal) chain.mineEmpty(10);
      return { ...started, tx };
    };

    test("to hear that one of them went through says nothing about the other", async () => {
      const { run, said, moved } = await together([1, 2]);
      await run("safe-pay", 2);
      expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
      await run("safe-pay", 1);
      expect(said("run-4")).toBe("EARLIER_SEND_LANDED");
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });

    test.each<[Kind, boolean]>([
      ["safe-swap", true],
      ["safe-swap", false],
      ["safe-bridge", true],
      ["safe-bridge", false],
      ["safe-pay", true],
      ["safe-pay", false],
    ])("%s: undone, and mined again without the second one (its block is known: %s)", async (kind, isBlockKnown) => {
      const { story, chain, tx, run, retry, said, moved } = await together([1, 2], kind, false);
      for (const id of ["run-1", "run-2"]) {
        await retry(id);
        expect([id, said(id)]).toEqual([id, "success"]);
      }
      // As when it comes from an earlier version.
      if (!isBlockKnown) story.forgetBlocks();
      story.undo(1);
      const [waiting] = chain.waiting;
      const { many } = waiting;
      if (!many) throw new Error("it isn't one of several requests");
      waiting.many = { ...many, inputs: [many.inputs[0]] };
      expect([chain.mine(waiting), waiting.hash]).toEqual([true, tx.hash]);
      expect([moved(1), moved(2)]).toEqual([1, 0]);
      await run(kind, 2);
      expect([said("run-3"), chain.requests.size]).toEqual(["EARLIER_SEND_OPEN", 2]);
      // The first one was executed again, so nothing is said about that.
      const first = allSends().find(({ runId }) => runId === "run-1");
      if (!isBlockKnown) expect(first?.doneBy?.isMissing).toBeUndefined();
    });

    test.each([
      ["two payments", [1, 2], "safe-pay", false],
      ["two equal payments", [1, 1], "safe-pay", false],
      ["two swaps", [1, 2], "safe-swap", false],
      ["two payments, and the service is down", [1, 2], "safe-pay", true],
      ["two equal payments, and the service is down", [1, 1], "safe-pay", true],
      ["two swaps, and the service is down", [1, 2], "safe-swap", true],
    ] as const)("%s: both runs count it, whichever is opened first", async (_name, wishes, kind, isDown) => {
      for (const order of [
        ["run-1", "run-2"],
        ["run-2", "run-1"],
      ]) {
        const { story, chain, tx, retry, said } = await together([...wishes], kind);
        if (isDown) story.down.add("service");
        for (const id of order) {
          await retry(id);
          expect([id, said(id)]).toEqual([id, "success"]);
          expect(Object.values(story.runs.get(id)?.results ?? {})[0].transactionHash).toBe(tx.hash);
        }
        expect([story.asked, chain.moves().length]).toEqual([0, 2]);
      }
    });
  });

  describe("a wallet that chooses its own nonce", () => {
    test("what was meant to replace another one is called out, and nothing further goes out by itself", async () => {
      const { story, run, retry, skip, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("two-swaps", 1, 2);
      await skip("run-1");
      expect([said("run-1", 1), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      await retry("run-1", true); // the second one should take the first one's nonce
      expect(said("run-1", 1)).toBe("NONCE_IGNORED");
      expect(runOutcome(story.runs.get("run-1") as ConsolidationState).steps.get("w2")?.mayBeSent).toBe(true);
      will({});
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await retry("run-2");
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      expect(story.asked).toBe(2);
    });

    test("also when it was an approval that should have replaced the earlier one", async () => {
      const script = { kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING };
      const { story, run, retry, skip, said, moved } = start(script);
      await run("swap", 1);
      await skip("run-1");
      story.script = { ...script, approves: true };
      await run("swap", 1);
      await retry("run-2", true);
      expect(said("run-2")).toBe("NONCE_IGNORED");
      expect(story.asked).toBe(2); // the first swap and the approval, and no second swap
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("one that never got an answer isn't forgotten when its replacement got another nonce", async () => {
      const script = { kinds: WALLET_KINDS, ignoresNonce: true };
      const will = { mines: false, closes: true, isVisible: false };
      const { story, chain, run, resume, retry, goOn, save, said, moved } = start({ ...script, will });
      await run("swap", 1);
      await resume("run-1");
      story.script = { ...script, approves: true, will: PENDING };
      await goOn("run-1");
      expect(said("run-1")).toBe("NONCE_IGNORED");
      for (const tx of [...chain.waiting].sort((a, b) => a.nonce - b.nonce)) chain.mine(tx);
      await retry("run-1"); // it turns out that the first one went through
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(runOutcome(save("run-1")).steps.get("w1")?.mayBeSent).toBe(true);
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("one that took the nonce that a later one asked for gives the wallet away", async () => {
      const { story, chain, run, retry, resume, said, moved, will } = start({
        kinds: SAFE_KINDS,
        ignoresNonce: true,
        will: { mines: false, isVisible: false },
      });
      // The person's own, at the nonce that the app asks for.
      chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run("safe-swap", 1); // at 6 instead of 5, and no node shows that
      chain.mine(chain.waiting[0]);
      will({ mines: false, isVisible: false, closes: true });
      await run("safe-swap", 2);
      // What used nonce 5 says nothing about the first one, so the person is asked.
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      await retry("run-2", true); // at 7 instead of 6
      expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([6, 7]);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      will({});
      await resume("run-2");
      expect([usesOwnNonces(YOU), story.asked]).toEqual([true, 2]);
      expect(said("run-2")).not.toBe("SAFE_TX_SUPERSEDED");
      story.finish();
      expect(moved(2)).toBe(1);
    });

    test("one that is stuck gives the wallet away, also when it had nothing to replace", async () => {
      const { story, chain, run } = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING });
      // Something of the person's own that the node doesn't show: the app asks for the same nonce.
      chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run("swap", 1);
      expect(story.log.join()).toContain("at nonce 6 instead of 5");
      expect(usesOwnNonces(YOU)).toBe(true);
    });

    test("an approval was to replace an earlier one, but no node says which nonce it has: the swap isn't sent", async () => {
      const { story, run, retry, goOn, said, moved } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      story.script = { kinds: WALLET_KINDS, approves: true, will: {} };
      const node = story.node();
      const getTransaction = vi.fn().mockRejectedValue(new Error("the node is down"));
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getTransaction } as never);
      await run("swap", 1);
      await goOn("run-2");
      expect([story.asked, said("run-2")]).toEqual([2, "SEND_UNCERTAIN"]);
      vi.mocked(getPublicClient).mockReturnValue(node as never);
      await retry("run-2");
      expect(said("run-2")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("cancelled in the wallet: it waits for the block of the cancellation, not for the nonce we asked for", async () => {
      const will = { mines: false, isVisible: false };
      const { story, chain, run, retry, said, moved, ...rest } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will,
      });
      const other = chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      const receipt = story.receipt.bind(story);
      vi.spyOn(story, "receipt").mockImplementationOnce((...args) => {
        chain.mine(other);
        chain.mineEmpty(10);
        chain.mine(chain.add({ from: YOU, nonce: 6, to: YOU, data: "0x" }));
        return receipt(...args);
      });
      await run("swap", 1);
      expect(usesOwnNonces(YOU)).toBe(true);
      rest.will({});
      const ours = chain.waiting[0];
      vi.mocked(sleep).mockImplementationOnce(async () => {
        chain.undo(1);
        chain.mine(ours);
      });
      await retry("run-1");
      story.finish();
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test("with nothing earlier open it is no problem", async () => {
      const { run, said } = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: {} });
      await run("two-swaps", 1, 2);
      expect([said("run-1"), said("run-1", 1)]).toEqual(["success", "success"]);
    });
  });

  describe("a run of an earlier version", () => {
    test.each<[Kind, boolean]>([
      ["pay", true],
      ["pay", false],
      ["swap", true],
      ["swap", false],
      ["safe-pay", true],
      ["safe-pay", false],
      ["safe-swap", true],
      ["safe-swap", false],
    ])("%s was sped up in the wallet, and a node still showed the first one: %s", async (kind, isShown) => {
      const { story, chain, run, said, moved, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      const [first] = chain.waiting;
      const runs = localStorage.getItem("octocash:consolidations") as string;
      localStorage.setItem("octocash:consolidations", asBefore(runs));
      localStorage.removeItem("octocash:sends");
      story.reload();
      will({});
      if (isShown) {
        await run(kind, 1);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      } else first.isVisible = false;
      const { from, nonce, to, data, value } = first;
      chain.mine(chain.add({ from, nonce, to, data, value }));
      chain.mineEmpty(10);
      const asked = story.asked;
      const last = await run(kind, 1);
      expect(said(last)).toBe(isShown || kind.startsWith("safe") ? "EARLIER_SEND_LANDED" : "EARLIER_SEND_OPEN");
      expect([story.asked, moved(1)]).toEqual([asked, 1]);
    });

    /** As such a version saved it: no prices, no attempt, and no note about what was sent for the request before. */
    const asOld = (state: ConsolidationState): ConsolidationState => ({
      ...state,
      metadata: {
        ...state.metadata,
        safe: {
          proposals: Object.fromEntries(
            Object.entries(state.metadata?.safe?.proposals ?? {}).map(([id, { sentBefore: _, ...record }]) => [
              id,
              record,
            ]),
          ),
        },
      },
      prices: undefined,
      plan: state.plan.map(({ attempt: _, ...step }) => ({
        ...step,
        transactionHash: undefined,
        retryHints: undefined,
      })),
    });

    const withoutList = (story: Story) => {
      const runs = localStorage.getItem("octocash:consolidations") as string;
      localStorage.setItem("octocash:consolidations", asBefore(runs));
      localStorage.removeItem("octocash:sends");
      story.reload();
      story.show([...story.runs.keys()]);
    };

    test.each<[string, Partial<Will>]>([
      ["rejected", { rejects: true }],
      ["closed the tab on", { closes: true, neverSends: true }],
    ])("a Safe's payment that they %s when it was sent again: the next try needs its own yes", async (_name, then) => {
      const { story, chain, run, retry, resume, save, said, will } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-pay", 1);
      await retry("run-1");
      will(then);
      const state = save("run-1");
      await story.execute(withSendAgain(state) as ConsolidationState, undefined, answerOf(state));
      expect(story.asked).toBe(2);
      chain.executeOther(OTHER);
      chain.mineEmpty(100);
      will({});
      // What is known of the request doesn't settle it either, apart from what the gate asks.
      const step = save("run-1").plan[0];
      const copy = { ...structuredClone(save("run-1")) };
      const sent = {
        ...step,
        sendAgain: undefined,
        attempt: undefined,
        transactionHash: undefined,
        retryHints: undefined,
      };
      expect(await settleProposal(sent, step.execution as SafeStepExecution, copy)).toEqual({ kind: "uncertain" });
      if (save("run-1").status === "executing") await resume("run-1");
      else await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 2]);
    });

    test("a shared Safe without a record of its request: Check again never makes another one", async () => {
      const { story, run, retry, save, said } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-swap", 1);
      const { safe: _, ...metadata } = save("run-1").metadata ?? {};
      story.save({ ...asOld(save("run-1")), metadata } as ConsolidationState);
      withoutList(story);
      const { size } = story.chain.requests;
      for (let i = 0; i < 3; i++) {
        await retry("run-1");
        expect([said("run-1"), story.chain.requests.size]).toEqual(["SEND_UNCERTAIN", size]);
      }
    });

    test("what its step sent is only known after the first answer, and the page says so", async () => {
      const { story, run, retry, save, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await retry("run-1");
      withoutList(story);
      will({});
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      // That is a new question, so it can be answered at once.
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    describe("a smart wallet's bundle that never got an answer, with another one sent after it", () => {
      const TITLE = "An older transaction may still be waiting";
      /** The first bundle still waits, the person agreed to a second one, and the record only has that. */
      const begin = async (kind: Kind, isOld = true) => {
        const all = start({ kinds: kindsOf(kind), will: { ...PENDING, closes: true, neverSends: false } });
        await all.run(kind, 1);
        all.will({});
        await all.resume("run-1");
        await all.goOn("run-1");
        expect([all.said("run-1"), all.story.asked]).toEqual(["success", 2]);
        if (isOld) withoutList(all.story);
        return all;
      };

      test.each<Kind>(["smart-swap", "smart-bridge"])("%s: a new run with the same tokens asks, once", async (kind) => {
        const { story, save, run, retry, said } = await begin(kind);
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
        const error = errorOf(save("run-2"));
        expect(error).toMatchObject({ title: TITLE, areUntraceable: true });
        expect(error?.message).toMatch(/smart wallet.*both can go through/);
        await retry("run-2", true);
        expect([said("run-2"), story.asked]).toEqual(["success", 3]);
        await run(kind, 1);
        expect([said("run-3"), story.asked]).toEqual(["success", 4]);
      });

      test("something that was really sent waits too: that is asked about first, and this one after it", async () => {
        const { story, save, run, goOn, said, will } = await begin("smart-swap", false);
        will(PENDING);
        await run("smart-swap", 2);
        await goOn("run-2");
        expect(story.asked).toBe(3);
        withoutList(story);
        will({});
        await run("smart-swap", 3);
        expect([errorOf(save("run-3"))?.title === TITLE, errorOf(save("run-3"))?.sends?.length]).toEqual([false, 1]);
        await goOn("run-3");
        expect([errorOf(save("run-3"))?.title, story.asked]).toEqual([TITLE, 3]);
        await goOn("run-3");
        expect([said("run-3"), story.asked]).toEqual(["success", 4]);
      });

      // Seed 36006006
      test.each([
        ["a month between the two answers", false],
        ["nobody answers for a month", true],
      ])("%s: it still has to be asked about", async (_name, isOnly) => {
        const { story, save, run, goOn, retry, said, will } = await begin("smart-swap", false);
        if (!isOnly) {
          will(PENDING);
          await run("smart-swap", 2);
          await goOn("run-2");
        }
        withoutList(story);
        will({});
        const id = await run("smart-swap", 3);
        const { asked } = story;
        expect([said(id), errorOf(save(id))?.title === TITLE]).toEqual(["EARLIER_SEND_OPEN", isOnly]);
        vi.setSystemTime(Date.now() + 32 * 86_400_000);
        pruneOldSends();
        await (isOnly ? retry : goOn)(id);
        expect([errorOf(save(id))?.title, story.asked]).toEqual([TITLE, asked]);
        await goOn(id);
        expect([said(id), story.asked]).toEqual(["success", asked + 1]);
      });

      test("it isn't in the wallet: never asked again", async () => {
        const { story, save, run, said } = await begin("smart-swap");
        await run("smart-swap", 1);
        await story.execute(withRetry(save("run-2")) as ConsolidationState, undefined, answerOf(save("run-2"), true));
        expect([said("run-2"), story.asked]).toEqual(["success", 3]);
        story.reload();
        await run("smart-swap", 1);
        expect([said("run-3"), story.asked]).toEqual(["success", 4]);
      });

      test("before an equal payment from another account too", async () => {
        const { story, run, said } = start({ kinds: ["smart-pay", "pay"], will: {} });
        await run("smart-pay", 1);
        withoutList(story);
        await run("pay", 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      });

      test.each<[string, (all: Awaited<ReturnType<typeof begin>>) => Promise<string>]>([
        ["for other tokens", ({ run }) => run("smart-bridge", 2)],
        ["for another wallet", ({ run }) => run("swap", 1)],
        [
          "a day later",
          ({ run }) => {
            vi.setSystemTime(Date.now() + 86_400_000);
            return run("smart-swap", 1);
          },
        ],
      ])("no question %s", async (_name, then) => {
        const { story, said, ...all } = await begin("smart-swap");
        await then({ story, said, ...all });
        expect([said("run-2"), story.asked]).toEqual(["success", 3]);
      });

      test("it is forgotten after the answer, and after a day, and never noted again", async () => {
        const guesses = () => allSends().filter(({ isGuess }) => isGuess).length;
        const { story, run, retry } = await begin("smart-swap");
        importOldSends();
        expect(guesses()).toBe(1);
        pruneOldSends();
        expect(guesses()).toBe(1);
        vi.setSystemTime(Date.now() + 86_400_000);
        pruneOldSends();
        importOldSends();
        expect(guesses()).toBe(0);

        withoutList(story);
        story.save({ ...(story.runs.get("run-1") as ConsolidationState) });
        vi.setSystemTime(Date.now() - 86_400_000);
        await run("smart-swap", 1);
        expect(guesses()).toBe(1);
        await retry("run-2", true);
        pruneOldSends();
        importOldSends();
        expect(guesses()).toBe(0);
      });

      test.each<Kind>(["swap", "safe-swap"])("no question for a %s of an earlier version", async (kind) => {
        const { story, run, said } = start({ kinds: kindsOf(kind), will: {} });
        await run(kind, 1);
        withoutList(story);
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 2]);
      });

      test("no question for a run of this version: the list has the first one, or it was over", async () => {
        const { story, run, said } = start({ kinds: SMART_KINDS, will: {} });
        await run("smart-swap", 1);
        story.reload();
        await run("smart-swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 2]);
      });

      test.each([
        ["it paid", false, 0, true],
        ["it only approved, so nothing that pays can be missing", true, 0, false],
        ["it was done a day ago", false, 86_400_001, false],
      ])("noted only for what paid in the last day: %s", async (_name, isApproval, later, isNoted) => {
        const { story, run } = start({ kinds: SMART_KINDS, will: {} });
        await run("smart-swap", 1);
        withoutList(story);
        const { metadata, ...state } = story.runs.get("run-1") as ConsolidationState;
        const bundles = Object.entries(metadata?.smart?.bundles ?? {}).map(([key, bundle]) => [
          key,
          { ...bundle, ...(isApproval ? { isApproval } : {}) },
        ]);
        expect(bundles.length).toBeGreaterThan(0);
        localStorage.removeItem("octocash:sends");
        vi.setSystemTime(Date.now() + later);
        importOldSends([{ ...state, metadata: { ...metadata, smart: { bundles: Object.fromEntries(bundles) } } }]);
        expect(allSends().some(({ isGuess }) => isGuess)).toBe(isNoted);
      });

      test("a run that stopped after one that failed goes on without it, and another run asks", async () => {
        const { story, run, retry, said, will } = start({ kinds: SMART_KINDS, will: { fails: true } });
        await run("smart-swap", 1);
        withoutList(story);
        will({});
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["success", 2]);
        await run("smart-swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
      });
    });

    test.each<Kind>(["safe-swap", "safe-pay"])(
      "%s: a resume finds that it went through, and the network undoes it",
      async (kind) => {
        const { story, chain, run, resume, said, moved, will } = start({ kinds: SAFE_KINDS, will: { closes: true } });
        await run(kind, 1);
        withoutList(story);
        await resume("run-1");
        expect(said("run-1")).toBe("success");
        chain.undo(1);
        will({});
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test.each<Kind>(["gas", "multi"])("%s: the first of its two payments can still go through", async (kind) => {
      const { story, run, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      story.tokens.set(2, USDC);
      await run(kind, 1, 2);
      withoutList(story);
      will({});
      await run(kind, 1, 2);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      story.finish();
      expect([moved(1), moved(2)]).toEqual([1, 0]);
    });

    test("a smart wallet's first swap went through, the second waits, and the network undoes the first", async () => {
      const { story, run, said, save } = start({ kinds: SMART_KINDS, isLoose: true, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, PENDING);
      await run("smart-multi", 1, 2);
      expect([said("run-1"), story.asked]).toEqual(["BUNDLE_NOT_CONFIRMED", 2]);
      withoutList(story);
      story.undo(1);
      await run("smart-multi", 1, 2);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
      // And one that an earlier version may have forgotten.
      const sends = save("run-2").plan[0].error?.sends ?? [];
      expect(sends.filter((id) => !id.endsWith(":forgotten"))).toHaveLength(2);
    });

    test("the same run goes on with its second swap, and nothing more is asked", async () => {
      const { story, run, retry, said, moved } = start({ kinds: SMART_KINDS, isLoose: true, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { rejects: true });
      await run("smart-multi", 1, 2);
      expect(said("run-1")).toBe("USER_REJECTED");
      withoutList(story);
      await retry("run-1");
      expect([said("run-1"), moved(1), moved(2)]).toEqual(["success", 1, 1]);
    });

    test("one that waits was asked for again, and that had no answer: both are asked about", async () => {
      const { story, run, retry, goOn, said, save, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      will({ ...PENDING, closes: true });
      await retry("run-1"); // only looks
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["executing", 2]);
      withoutList(story);
      will({});
      await run("swap", 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
      expect(save("run-2").plan[0].error?.sends).toHaveLength(2);
      // The one with a hash is over, and that says nothing about the other.
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      const sends = stored.sends.filter(({ hashes }: OpenSend) => hashes.length === 0);
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends }));
      importOldSends();
      expect(allSends().filter(({ hashes }) => hashes.length === 0)).toHaveLength(1);
    });

    test.each(["unanswered", "mayMiss"])(
      "only an approval has a hash, and one request before it had no answer (%s)",
      async (mark) => {
        const { story, chain, save, run, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
        await run("swap", 1);
        const data = `0x095ea7b3${"0".repeat(128)}` as Hex;
        const approval = chain.add({ from: YOU, nonce: 6, to: DAI, data });
        const state = save("run-1");
        const [step] = state.plan;
        const sent = [{ hash: approval.hash, isFinalCall: false }];
        const attempt = { ...(step.attempt as SendAttempt), sent, [mark]: true };
        story.save({ ...state, plan: [{ ...step, attempt, transactionHash: undefined }] });
        withoutList(story);
        will({});
        await run("swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test("two requests at one nonce, and the wallet put the second elsewhere: the first being over says nothing about it", async () => {
      const { story, chain, run, retry, goOn, said, moved, spendNonce, will } = start({
        kinds: WALLET_KINDS,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      story.ignoresNonce = true;
      will({ mines: false, isVisible: false });
      await goOn("run-1");
      expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 6]);
      spendNonce();
      chain.mineEmpty(10);
      withoutList(story);
      will({});
      await run("swap", 1);
      expect([said("run-2"), story.asked, moved(1)]).toEqual(["EARLIER_SEND_OPEN", 2, 0]);
    });

    test("two swaps: Retry finds that both went through, and the network undoes them: the first isn't sent beside the new one", async () => {
      const { story, chain, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, PENDING);
      await run("multi", 1, 2);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      withoutList(story);
      chain.mine(chain.waiting[0]);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
      story.undo(2);
      await run("multi", 1, 2);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
      // It takes the place of the first one, and asks about the second.
      await retry("run-2", true);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("a swap whose calls weren't saved lost its nonce to an approval: that is no swap, so it is over", async () => {
      const { story, chain, run, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      expect(stored.sends).toMatchObject([{ nonce: 5, isNonceSeen: true }]);
      const sends = stored.sends.map((one: OpenSend) => ({ ...one, content: undefined }));
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends }));
      chain.waiting = [];
      const data = `0x095ea7b3${"0".repeat(128)}` as Hex;
      chain.mine(chain.add({ from: YOU, nonce: 5, to: DAI, data }));
      chain.mineEmpty(10);
      will({});
      await run("swap", 1);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
    });

    test("two swaps: its approval isn't taken for a payment", async () => {
      const { story, chain, run, said, will } = start({ kinds: WALLET_KINDS, approves: true, will: PENDING });
      story.tokens.set(2, USDC);
      await run("multi", 1, 2);
      expect(chain.waiting.map(({ data }) => data.slice(0, 10))).toEqual(["0x095ea7b3"]);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      withoutList(story);
      will({});
      await run("multi", 1, 2);
      expect(said("run-2")).toBe("success");
    });

    test.each<Kind>(["smart-swap", "smart-multi", "smart-gas", "smart-pay"])(
      "%s: the wallet was asked, and its answer was never heard",
      async (kind) => {
        const { story, run, said, will } = start({ kinds: SMART_KINDS, will: { ...PENDING, closes: true } });
        const wishes = kind === "smart-multi" || kind === "smart-gas" ? [1, 2] : [1];
        await run(kind, ...wishes);
        withoutList(story);
        will({});
        await run(kind, ...wishes);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test.each<Kind>(["swap", "safe-swap", "smart-swap", "pay"])(
      "%s: it failed, and the network undid that block: the record alone is no proof",
      async (kind) => {
        const { story, chain, run, said, moved, will } = start({ kinds: kindsOf(kind), will: { fails: true } });
        await run(kind, 1);
        expect([moved(1), chain.waiting]).toEqual([0, []]);
        withoutList(story);
        chain.undo(1);
        expect(chain.waiting).toHaveLength(1);
        will({});
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test("a smart wallet's first deposit was done, and its run stopped at the second: a new run hears of it", async () => {
      const { story, run, skip, said, will } = start({ kinds: SMART_KINDS, will: {} });
      onRequest(story, 2, { rejects: true });
      await run("smart-gas", 1, 2);
      expect(said("run-1")).toBe("USER_REJECTED");
      await skip("run-1");
      withoutList(story);
      will({});
      await run("smart-gas", 1, 2);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_LANDED", 2]);
    });

    test("a smart wallet's note that the person was told isn't taken for one more request", async () => {
      const { story, chain, save, run, resume, goOn, said, will } = start({ kinds: SMART_KINDS, will: PENDING });
      await run("smart-swap", 1);
      story.reload();
      const spy = vi.spyOn(story.wallet, "getCallsStatus").mockRejectedValue(new Error("unknown bundle"));
      // The tab closed while it waited for the bundle.
      const state = save("run-1");
      const plan = state.plan.map((step) => ({ ...step, status: "executing" as const, error: undefined }));
      story.save({ ...state, status: "executing", results: {}, plan });
      await resume("run-1");
      expect([said("run-1"), save("run-1").plan[0].attempt?.isNote]).toEqual(["SEND_UNCERTAIN", true]);
      spy.mockRestore();
      chain.mineBundle(chain.waiting[0]);
      chain.mineEmpty(10);
      will({});
      await run("smart-swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      await goOn("run-2");
      expect(said("run-2")).toBe("success");
    });

    test("another owner executed it, and what our wallet sent for it can still go through", async () => {
      const { story, chain, run, retry, said, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      chain.setThreshold(1);
      will(PENDING);
      await run("safe-pay", 1);
      await retry("run-2", true);
      // Ours is good at any number, so it isn't over when another owner executes the same.
      expect(allSends().some(({ hashes, safe }) => hashes.length > 0 && safe?.isAnyNumber)).toBe(true);
      const [request] = chain.requests.values();
      expect(chain.executeRequest(request, OTHER)).toBe(true);
      await retry("run-2");
      expect(said("run-2")).toBe("success");
      withoutList(story);
      will({});
      const { asked } = story;
      await run("safe-pay", 1);
      expect([said("run-3"), story.asked]).toEqual(["EARLIER_SEND_OPEN", asked]);
    });

    describe("a step with two payments is done, the list is gone, and the network undoes both", () => {
      test.each<[Kind, string]>([
        ["gas", "this version"],
        ["multi", "this version"],
        ["smart-gas", "this version"],
        ["gas", "an earlier version"],
        ["smart-gas", "an earlier version"],
        ["smart-gas", "an earlier version that didn't list top-ups"],
      ])("%s of %s: both are asked about", async (kind, from) => {
        const { story, run, retry, said, save } = start({ kinds: kindsOf(kind), will: {} });
        await run(kind, 1, 2);
        const hashes = story.issued.map(({ hash }) => hash);
        expect([said("run-1"), hashes.length]).toEqual(["success", 2]);
        if (from === "this version") {
          localStorage.removeItem("octocash:sends");
          story.forgotten();
          story.reload();
        } else {
          const runs = localStorage.getItem("octocash:consolidations") as string;
          const stored = JSON.parse(runs.replace(/,"alsoSent":\[[^\]]*\]/g, ""));
          if (from !== "an earlier version") delete stored.json["run-1"].metadata.gasRefuels;
          localStorage.setItem("octocash:consolidations", JSON.stringify(stored));
          withoutList(story);
        }
        story.undo(2);
        await run(kind, 1, 2);
        if (from === "this version") {
          expect(said("run-2")).toBe("EARLIER_SENDS_UNREADABLE");
          await retry("run-2", true);
        }
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        const [{ error }] = save("run-2").plan;
        expect(error?.title).toBe("Two earlier transactions may still go through");
        expect(error?.message).toContain("all of them can go through");
        const named = error?.sends?.flatMap((id) => story.behind(id).map(({ hash }) => hash));
        expect(new Set(named)).toEqual(new Set(hashes));
        expect(story.asked).toBe(2);
      });

      test.each([true, false])(
        "the first request never got an answer, and the second one finished the step (list: %s)",
        async (hasList) => {
          const { story, run, resume, retry, said, will } = start({
            kinds: WALLET_KINDS,
            will: { closes: true, neverSends: true },
          });
          await run("swap", 1);
          story.reload();
          will({});
          await resume("run-1");
          expect(said("run-1")).toBe("SEND_UNCERTAIN");
          await retry("run-1", true);
          expect([said("run-1"), story.asked]).toEqual(["success", 2]);
          if (!hasList) {
            localStorage.removeItem("octocash:sends");
            story.forgotten();
            story.reload();
          }
          await run("swap", 1);
          if (!hasList) await retry("run-2", true);
          expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
        },
      );

      test("a step with one payment saves nothing more than its hash", async () => {
        const { save, run } = start({ kinds: WALLET_KINDS, will: {} });
        await run("swap", 1);
        expect(save("run-1").results.w1).not.toHaveProperty("alsoSent");
      });
    });

    test.each<Kind>(["safe-pay", "safe-swap"])("%s: our own wallet executed it, so nothing is asked", async (kind) => {
      const { story, run, said } = start({ kinds: SAFE_KINDS, will: {} });
      await run(kind, 1);
      withoutList(story);
      await run(kind, 2);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
    });

    test("a Safe with one signature: with only its record left, it goes out again after the answer", async () => {
      const { story, run, retry, said } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-swap", 1);
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      withoutList(story);
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
    });

    test.each([true, false])(
      "an approval took the nonce of the swap, and is no payment (in the record: %s)",
      async (isNamed) => {
        const { story, chain, save, run, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
        await run("swap", 1);
        const data = `0x095ea7b3${"0".repeat(128)}` as Hex;
        const approval = chain.add({ from: YOU, nonce: 5, to: DAI, data });
        chain.mine(approval);
        const state = save("run-1");
        const [step] = state.plan;
        const attempt = step.attempt as SendAttempt;
        const sent = [...attempt.sent, ...(isNamed ? [{ hash: approval.hash, isFinalCall: false, item: 0 }] : [])];
        story.save({ ...state, plan: [{ ...step, attempt: { ...attempt, sent } }] });
        chain.mineEmpty(chain.lag + 1);
        withoutList(story);
        will({});
        await run("swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 2]);
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test.each<Kind>(["swap", "gas", "smart-swap", "smart-multi"])(
      "%s: from before anything was saved ahead of asking, and the tab closed while it was sent",
      async (kind) => {
        const { story, save, run, resume, said, will } = start({
          kinds: kindsOf(kind),
          will: { ...PENDING, closes: true },
        });
        const wishes = kind === "swap" || kind === "smart-swap" ? [1] : [1, 2];
        await run(kind, ...wishes);
        localStorage.clear();
        story.reload();
        const state = save("run-1");
        story.save({ ...state, prices: undefined, plan: state.plan.map((step) => ({ ...step, attempt: undefined })) });
        will({});
        await run(kind, ...wishes);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
        // Also once its own run said that it can't tell.
        localStorage.removeItem("octocash:sends");
        story.reload();
        await resume("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        await run(kind, ...wishes);
        expect([said("run-3"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test("a Safe's request with the sender's mark isn't over when its number is used", async () => {
      const { story, chain, run, save, retry, said, moved } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-swap", 1);
      localStorage.clear();
      story.save(asOld(save("run-1")));
      chain.executeOther(OTHER);
      chain.mineEmpty(5);
      story.script = { kinds: SAFE_KINDS, will: {} };
      await retry("run-1");
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(story.asked).toBe(1);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("one where nothing was asked goes on as before", async () => {
      const { story, run, save, retry, said } = start({ kinds: SAFE_KINDS, will: { rejects: true } });
      await run("safe-swap", 1);
      localStorage.clear();
      story.save({ ...asOld(save("run-1")), metadata: undefined });
      story.script = { kinds: SAFE_KINDS, will: {} };
      await retry("run-1");
      expect(said("run-1")).toBe("success");
    });

    test("what it left open counts for a new run, also after History is cleared", async () => {
      const { story, run, retry, save, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      localStorage.clear();
      const state = save("run-1");
      story.save({
        ...state,
        plan: state.plan.map((step) => {
          if (!step.attempt) return step;
          const { isListed: _, ...attempt } = step.attempt;
          return { ...step, attempt };
        }),
      });
      story.clearHistory();
      will({});
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN"); // such a version didn't note which app it was
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });
  });

  test("the sender approved on chain, somebody else executes, and one signature becomes enough", async () => {
    const { story, chain, save, run, retry, moved, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
    await run("safe-swap", 1);
    const [request] = chain.requests.values();
    chain.approve(request, SECOND);
    // That wallet sends it as well.
    for (const { execution } of save("run-1").plan) {
      if (execution?.via === "safe") execution.executorAddress = SECOND;
    }
    will(PENDING);
    await retry("run-1");
    expect(story.asked).toBe(1);
    expect(chain.waiting).toHaveLength(1);
    expect(chain.executeRequest(request, OTHER)).toBe(true);
    chain.setThreshold(1);
    expect(chain.tryOut(chain.waiting[0])).toEqual([]); // ours can't do anything at the next number
    story.finish();
    expect(moved(1)).toBe(1);
  });

  describe("a block that can still be undone", () => {
    test("another transaction used the nonce: nothing is sent before that counts for good", async () => {
      const { story, chain, run, skip, said, moved, spendNonce, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await skip("run-1");
      spendNonce();
      will({});
      // The network undoes that block while the app waits, and ours goes through instead.
      const [first] = chain.waiting;
      vi.mocked(sleep).mockImplementationOnce(async () => {
        chain.undo(1);
        chain.mine(chain.waiting.find(({ hash }) => hash === first.hash) as Tx);
      });
      await run("swap", 1);
      expect(sleep).toHaveBeenCalled();
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(story.asked).toBe(1);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("once it counts for good the run goes on by itself", async () => {
      const { run, skip, said, spendNonce, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await skip("run-1");
      spendNonce();
      will({});
      await run("swap", 1);
      expect(vi.mocked(sleep).mock.calls.length).toBeGreaterThan(0);
      expect(said("run-2")).toBe("success");
    });
  });

  describe("one gate for every request", () => {
    /** The wallet gets only the nth request from now on as `will` says. */
    const land = ({ chain }: Story) => {
      while (chain.waiting.some((tx) => (tx.bundle ? chain.mineBundle(tx) : chain.mine(tx))));
    };
    const DAY = 86_400_000;

    test("R1: the second swap of a step takes the nonce of an earlier one, also after the first went through", async () => {
      const { story, run, said, retry, goOn, skip, moved, will } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { rejects: true });
      await run("multi", 1, 2);
      expect(said("run-1")).toBe("USER_REJECTED");
      will(PENDING);
      await run("swap", 2);
      expect(said("run-2")).toBe("TIMEOUT");
      await skip("run-2");
      will({});
      await retry("run-1");
      // One of its two swaps is done, so it asks about the rest first.
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      await goOn("run-1");
      expect(said("run-1")).toBe("EARLIER_SEND_OPEN");
      await goOn("run-1");
      expect(said("run-1")).toBe("success");
      land(story);
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });

    test("R1: a smart wallet that sends one by one can't take it, so it asks", async () => {
      const { story, run, said, retry, skip, moved, will } = start({ kinds: SMART_KINDS, isLoose: true, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { rejects: true });
      await run("smart-multi", 1, 2);
      will(PENDING);
      await run("smart-swap", 2);
      expect(said("run-2")).toBe("BUNDLE_NOT_CONFIRMED");
      await skip("run-2");
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("EARLIER_SEND_OPEN");
      land(story);
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });

    test("R2: a first swap that was seen to work isn't news for a later run", async () => {
      const { story, run, said, skip } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { rejects: true });
      await run("multi", 1, 2);
      await skip("run-1");
      vi.setSystemTime(Date.now() + DAY);
      await run("swap", 3);
      expect(said("run-2")).toBe("success");
    });

    test.each(["{oops", "[]", '{"sends":[null]}', '{"sends":[{"id":"x"}]}', '{"sends":"gone"}'])(
      "R3: damaged memory %s isn't an empty one",
      async (raw) => {
        const { story, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          will: { ...PENDING, isVisible: false },
        });
        await run("swap", 1);
        localStorage.setItem("octocash:sends", raw);
        story.isDamaged = true;
        will(PENDING);
        await run("swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        await retry("run-2"); // that alone is no answer
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        // What History still knows is asked about or replaced. The question itself comes once.
        await retry("run-2", true);
        expect(said("run-2")).not.toBe("EARLIER_SENDS_UNREADABLE");
        story.finish();
        expect(moved(1)).toBe(1);
        await run("swap", 2);
        expect(said("run-3")).not.toBe("EARLIER_SENDS_UNREADABLE");
      },
    );

    test("R3: with damaged memory a step isn't called done before the question", async () => {
      const { story, chain, run, retry, said, moved } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      chain.mine(chain.waiting[0]);
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      await retry("run-1");
      expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
      await retry("run-1", true);
      expect(said("run-1")).not.toBe("EARLIER_SENDS_UNREADABLE");
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test.each<Kind>(["pay", "safe-pay"])("%s: a try that failed isn't also the one after it", async (kind) => {
      const { story, chain, run, retry, said, moved, will, save } = start({
        kinds: kindsOf(kind),
        ignoresNonce: true,
        will: { ...PENDING, fails: true },
      });
      await run(kind, 1);
      // It should replace the first one. The wallet gives it the next nonce, and nobody hears of it.
      will({ ...PENDING, closes: true });
      await retry("run-1");
      await story.sendAgain(save("run-1"), 1);
      expect([story.asked, chain.waiting.length]).toEqual([2, 2]);
      chain.mine(chain.waiting.find(({ failures }) => failures) as (typeof chain.waiting)[number]);
      chain.mineEmpty(10);
      will({});
      await run(kind, 1);
      await run(kind, 1);
      expect([said("run-2"), said("run-3")]).toEqual(["EARLIER_SEND_OPEN", "EARLIER_SEND_OPEN"]);
      land(story);
      expect(moved(1)).toBe(1);
    });

    test("a payment that is sent again twice, and asked for once, is one request", async () => {
      const { story, chain, run, retry, said, save, spendNonce } = start({
        kinds: kindsOf("safe-pay"),
        will: PENDING,
      });
      await run("safe-pay", 1);
      chain.executeOther(OTHER);
      await retry("run-1");
      // Both stop before the wallet is asked: the answer got lost.
      for (let turn = 0; turn < 2; turn++) await story.execute(withSendAgain(save("run-1")) as ConsolidationState);
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      expect(save("run-1").payment?.earlierTries).toMatchObject([{ isListed: true }, { isListed: true, hashes: [] }]);
      spendNonce();
      chain.mineEmpty(10);
      await run("safe-pay", 1);
      expect(said("run-2")).not.toBe("EARLIER_SEND_OPEN");
      expect(openSends().filter(({ runId }) => runId === "run-1")).toEqual([]);
    });

    test("nor is one after the step was looked at again", async () => {
      const { story, chain, run, retry, goOn, said, save } = start({ kinds: kindsOf("safe-pay"), will: PENDING });
      await run("safe-pay", 1);
      story.script = { kinds: kindsOf("safe-pay"), will: {} };
      await run("safe-pay", 1);
      await goOn("run-2"); // takes the nonce of the first one
      chain.mineEmpty(10);
      for (const send of finishedSends()) if (send.doneBy) observe(send, { ...send.doneBy, isFinal: true }); // and that is seen to be final
      story.down.add("service");
      await retry("run-1");
      story.down.add("receipt");
      const [record] = Object.values(save("run-1").metadata?.safe?.proposals ?? {});
      await story.execute(withRetry(save("run-1")) as ConsolidationState, record.safeTxHash);
      // Run-2 paid the same after run-1 was planned: that is asked first. Then "Send a second payment".
      expect(said("run-1")).toBe("EARLIER_SEND_LANDED");
      await story.execute(withRetry(save("run-1")) as ConsolidationState, undefined, answerOf(save("run-1")));
      expect([said("run-1"), save("run-1").plan[0].attempt]).toEqual(["PAYMENT_UNCERTAIN", undefined]);
      story.down.clear();
      await story.sendAgain(save("run-1"), 1);
      expect(save("run-1").payment?.earlierTries).toMatchObject([{ isListed: true, hashes: [] }]);
    });

    test("a swap that failed, and went through after the network undid that, isn't called unsent any more", async () => {
      const { story, chain, run, said, save } = start({ kinds: WALLET_KINDS, will: { fails: true } });
      await run("swap", 1);
      const mayBeSent = () => runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id)?.mayBeSent;
      expect(mayBeSent()).toBe(false);
      story.undo(1);
      const [failed] = chain.waiting;
      chain.waiting = [];
      // Sped up in the wallet, and now it works.
      chain.mine(chain.add({ from: failed.from, to: failed.to, data: failed.data, nonce: failed.nonce }));
      story.script = { kinds: WALLET_KINDS, will: {} };
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(mayBeSent()).toBe(true);
    });

    test("nor is one of a step that never asked a wallet", async () => {
      const { story, chain, run, retry, said, save } = start({ kinds: kindsOf("safe-pay"), will: { refuses: true } });
      chain.setThreshold(2);
      await run("safe-pay", 1);
      chain.executeOther(OTHER);
      story.down.add("safe");
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 0]);
      await story.sendAgain(save("run-1"), 1);
      expect(save("run-1").payment?.earlierTries).toMatchObject([{ isListed: true, hashes: [] }]);
    });

    describe("a step is done, and full storage can't say so", () => {
      const KINDS: Kind[] = ["swap", "pay", "smart-swap", "smart-pay", "safe-swap", "safe-pay"];
      /** There is no room to store a run as done, until the returned function is called. */
      const keepOut = () => {
        const original = vi.mocked(Storage.prototype.setItem).getMockImplementation() as typeof setItem;
        vi.mocked(Storage.prototype.setItem).mockImplementation(function (this: Storage, key, value) {
          const isDone = key === "octocash:consolidations" && value.includes('"status":"success"');
          if (isDone) throw new DOMException("full", "QuotaExceededError");
          original.call(this, key, value);
        });
        return () => void vi.mocked(Storage.prototype.setItem).mockImplementation(original);
      };
      const reload = (story: Story) => {
        forgetUnsavedSends();
        forgetUnsavedConsolidations();
        for (const [id, state] of Object.entries(getSnapshot())) story.runs.set(id, structuredClone(state));
      };

      test.each(KINDS)("%s: after a reload nothing pays again, and a new run hears it", async (kind) => {
        const { story, run, resume, said, moved } = start({ kinds: kindsOf(kind), will: {} });
        const makeRoom = keepOut();
        await run(kind, 1);
        expect([said("run-1"), moved(1)]).toEqual(["success", 1]);
        reload(story);
        expect(said("run-1")).not.toBe("success");
        makeRoom();
        await run(kind, 1);
        expect([said("run-2"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
        await resume("run-1");
        expect(moved(1)).toBe(1);
      });

      test.each(KINDS)("%s: nobody is asked in the same tab, nor once it is stored", async (kind) => {
        const { story, run, said } = start({ kinds: kindsOf(kind), will: {} });
        const makeRoom = keepOut();
        await run(kind, 1);
        await run(kind, 2);
        expect(said("run-2")).toBe("success");
        makeRoom();
        await run(kind, 3);
        reload(story);
        await run(kind, 4);
        expect([said("run-3"), said("run-4")]).toEqual(["success", "success"]);
      });
    });

    test("R4: with full storage History isn't cleared when what an old run sent can't be kept", async () => {
      const { story, run, retry, said, moved, will, save } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      const old = save("run-1");
      const [step] = old.plan;
      if (step.attempt) delete step.attempt.isListed;
      old.prices = undefined as never;
      localStorage.clear();
      story.save(old);
      room = used();
      // Only the removal makes room, and what it sent is far smaller than the run.
      expect(story.clearHistory()).toBe(true);
      expect([Object.keys(getSnapshot()), openSends().length]).toEqual([[], 1]);
      room = Number.POSITIVE_INFINITY;
      will({});
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN"); // such a version didn't note which app it was
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      land(story);
      expect(moved(1)).toBe(1);
    });

    test("R4: when there is no room at all nothing is deleted", async () => {
      const { story, run, save } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      const old = save("run-1");
      const [step] = old.plan;
      if (step.attempt) delete step.attempt.isListed;
      localStorage.clear();
      story.save(old);
      const before = { ...localStorage };
      const original = vi.mocked(Storage.prototype.setItem).getMockImplementation() as typeof setItem;
      vi.mocked(Storage.prototype.setItem).mockImplementation(function (this: Storage, key, value) {
        if (key === "octocash:sends") throw new DOMException("full", "QuotaExceededError");
        original.call(this, key, value);
      });
      expect(story.clearHistory()).toBe(false);
      vi.mocked(Storage.prototype.setItem).mockImplementation(original);
      expect({ ...localStorage }["octocash:consolidations"]).toBe(before["octocash:consolidations"]);
      expect(Object.keys(getSnapshot())).toEqual(["run-1"]);
    });

    test("R4: a payment that the other owners got to sign is kept too", async () => {
      const { story, chain, run, said, moved, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      room = used();
      expect(story.clearHistory()).toBe(true);
      room = Number.POSITIVE_INFINITY;
      const [request] = [...chain.requests.values()];
      chain.sign(request, OTHER);
      chain.executeRequest(request, OTHER);
      chain.mineEmpty(6);
      will({});
      await run("safe-pay", 1);
      expect([said("run-2"), moved(1), chain.requests.size]).toEqual(["EARLIER_SEND_LANDED", 1, 1]);
    });

    test.each<[Kind, boolean]>([
      ["smart-swap", false],
      ["swap", true],
    ])(
      "R5, R9: %s: what got no answer is asked about until the person says that it isn't there",
      async (kind, isDown) => {
        const { story, run, skip, said, will } = start({ kinds: kindsOf(kind), will: { breaks: true } });
        if (isDown) story.down.add("nonce");
        await run(kind, 1);
        await skip("run-1");
        story.down.clear();
        will({});
        await run(kind, 2);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        const state = story.runs.get("run-2") as ConsolidationState;
        expect(state.plan[0].error?.areUntraceable).toBe(true);
        await story.execute(withRetry(state) as ConsolidationState, undefined, answerOf(state, true));
        expect(said("run-2")).toBe("success");
        for (const wish of [3, 4]) {
          vi.setSystemTime(Date.now() + 30 * DAY);
          expect(said(await run(kind, wish))).toBe("success");
        }
      },
    );

    test("R5: saying that one isn't in the wallet silences nothing else", async () => {
      const { story, run, skip, said, will } = start({ kinds: SMART_KINDS, will: PENDING });
      await run("smart-swap", 1);
      await skip("run-1");
      will({ breaks: true });
      await run("smart-swap", 2);
      const asks = story.runs.get("run-2") as ConsolidationState;
      expect([said("run-2"), asks.plan[0].error?.areUntraceable]).toEqual(["EARLIER_SEND_OPEN", undefined]);
      await story.execute(withRetry(asks) as ConsolidationState, undefined, answerOf(asks, true));
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
    });

    test("R6: a swap that failed doesn't hold up a payment in another token", async () => {
      const { chain, run, said } = start({ kinds: WALLET_KINDS, will: {} });
      chain.breakNext();
      await run("swap", 1);
      vi.mocked(sleep).mockClear();
      await run("pay", 2);
      expect([said("run-2"), vi.mocked(sleep).mock.calls.length]).toEqual(["success", 0]);
    });

    test("R7: a swap leaves a payment in another token that waits alone", async () => {
      const { story, run, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      will(PENDING);
      await run("swap", 2);
      expect(said("run-2")).toBe("TIMEOUT");
      story.finish();
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });

    test("R7: where it has to take that nonce, it says what it cancels, and asks", async () => {
      const { story, run, said, retry, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      vi.mocked(getTransactionCount).mockResolvedValue(5); // a node that doesn't know the payment
      will({});
      await run("swap", 2);
      expect([said("run-2"), story.asked]).toEqual(["WOULD_CANCEL_EARLIER", 1]);
      await retry("run-2");
      expect([said("run-2"), story.asked]).toEqual(["WOULD_CANCEL_EARLIER", 1]);
      await retry("run-2", true);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
      story.finish();
      expect([moved(1), moved(2)]).toEqual([0, 1]);
    });

    test.each<Kind>(["swap", "pay"])("R8 %s: the nonce was used by something nobody showed", async (kind) => {
      const { story, chain, run, said, moved, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: { ...PENDING, isVisible: false },
      });
      const own = chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run(kind, 1);
      chain.mine(own);
      chain.mineEmpty(6);
      will({});
      await run(kind, 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      land(story);
      expect(moved(1)).toBe(1);
    });

    test.each<Kind>(["swap", "smart-swap"])(
      "R10 %s: one that failed, until its block can't be undone",
      async (kind) => {
        const { story, chain, run, skip, said, moved, will } = start({ kinds: kindsOf(kind), will: { fails: true } });
        await run(kind, 1);
        await skip("run-1");
        const [failed] = chain.blocks.flatMap(({ txs }) => txs);
        expect(failed?.status).toBe("reverted");
        // While the new run waits the block is undone, and now it goes through.
        vi.mocked(sleep).mockImplementationOnce(async () => {
          chain.undo(1);
          const again = chain.waiting.find(({ hash }) => hash === failed.hash) as Tx;
          if (again.bundle) chain.mineBundle(again);
          else chain.mine(again);
        });
        will({});
        await run(kind, 1);
        expect([said("run-2"), story.asked, moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1, 1]);
      },
    );

    test("one that was sped up in the wallet and failed isn't over until its block can't be undone", async () => {
      const { story, chain, run, skip, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await skip("run-1");
      // Under another hash, so only its nonce and what it does tell that it is ours.
      const [first] = chain.waiting;
      const fast = chain.add({ from: YOU, to: first.to, data: first.data, nonce: first.nonce });
      chain.breakNext();
      chain.mine(fast);
      expect(chain.mined(fast.hash)?.tx.status).toBe("reverted");
      vi.mocked(sleep).mockImplementationOnce(async () => {
        chain.undo(1);
        chain.mine(chain.waiting.find(({ hash }) => hash === first.hash) ?? first);
      });
      will({});
      await run("swap", 1);
      expect([said("run-2"), story.asked, moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1, 1]);
    });

    test("what worked before its step stopped is news for a run that was planned before", async () => {
      const { story, run, said, retry, skip, moved, will } = start({ kinds: WALLET_KINDS, will: { rejects: true } });
      story.tokens.set(2, USDC);
      await run("swap", 1);
      will({});
      onRequest(story, 2, { rejects: true });
      await run("multi", 1, 2);
      await skip("run-2");
      await retry("run-1");
      expect([said("run-1"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
    });

    test("a wallet that refuses a replacement doesn't take back the first request", async () => {
      const { story, run, said, retry, goOn, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      will({ rejects: true });
      await retry("run-1"); // only looks
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["USER_REJECTED", 2]);
      const [step] = (story.runs.get("run-1") as ConsolidationState).plan;
      expect(step.attempt?.sent).toHaveLength(1);
      expect(openSends()).toHaveLength(1);
    });

    test.each([true, false])(
      "one transaction isn't two of the same step (the wallet is known: %s)",
      async (isKnown) => {
        const { story, chain, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          ignoresNonce: true,
          will: PENDING,
        });
        await run("pay", 1);
        await retry("run-1");
        will({ ...PENDING, isVisible: false });
        await story.sendAgain(story.runs.get("run-1") as ConsolidationState, 1); // meant for nonce 5 too, and it is at 6
        const [first] = chain.waiting;
        expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 6]);
        if (isKnown) noteOwnNonces(YOU);
        // Sped up in the wallet, so only its nonce and what it does tell that this is ours.
        chain.waiting = chain.waiting.filter((tx) => tx !== first);
        chain.mine(chain.add({ from: first.from, to: first.to, data: first.data, nonce: 5 }));
        chain.mineEmpty(10);
        will({});
        await run("pay", 1);
        expect([said("run-2"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
        await retry("run-2", true);
        expect([said("run-2"), story.asked, moved(1)]).toEqual(["EARLIER_SEND_OPEN", 2, 1]);
      },
    );

    test("a Safe's swap that the others executed is news for a run that was planned before, and not for a later one", async () => {
      const { chain, run, retry, said, moved, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: { rejects: true },
      });
      await run("safe-swap", 1);
      will({});
      await run("safe-swap", 1);
      const [request] = [...chain.requests.values()];
      chain.sign(request, OTHER);
      chain.executeRequest(request, OTHER);
      chain.mineEmpty(6);
      vi.setSystemTime(Date.now() + 120_000);
      await run("safe-swap", 3);
      expect(said("run-3")).toBe("SAFE_CONFIRMATION_TIMEOUT"); // it got its request
      await retry("run-1");
      expect([said("run-1"), moved(1), chain.requests.size]).toEqual(["EARLIER_SEND_LANDED", 1, 2]);
    });

    describe("a Safe batch of two swaps that a co-owner executed", () => {
      /** Two runs that each want one of its tokens, planned before it was executed. */
      const batch = async () => {
        const started = start({ kinds: SAFE_KINDS, threshold: 2, will: { rejects: true } });
        const { story, chain, run, will } = started;
        story.tokens.set(2, USDC);
        await run("safe-swap", 1);
        await run("safe-swap", 2);
        will({});
        await run("safe-batch", 1, 2);
        const execute = () => {
          const [request] = [...chain.requests.values()];
          chain.sign(request, OTHER);
          chain.executeRequest(request, OTHER);
          chain.mineEmpty(6);
        };
        return { ...started, execute };
      };
      const orders = [
        ["run-1", "run-2"],
        ["run-2", "run-1"],
      ];

      test.each(orders)("both hear it, %s first", async (...order) => {
        const { chain, retry, said, moved, execute } = await batch();
        execute();
        for (const id of order) await retry(id);
        expect(order.map((id) => said(id))).toEqual(["EARLIER_SEND_LANDED", "EARLIER_SEND_LANDED"]);
        expect([moved(1), moved(2), chain.requests.size]).toEqual([1, 1, 1]);
      });

      test.each(orders)("also when one of its steps is done already, %s first", async (...order) => {
        const { story, save, retry, said, moved, execute } = await batch();
        execute();
        const state = save("run-3");
        const plan = state.plan.map((step, i) => (i === 0 ? { ...step, status: "success" as const } : step));
        story.save({ ...state, plan });
        for (const id of order) await retry(id);
        expect(order.map((id) => said(id))).toEqual(["EARLIER_SEND_LANDED", "EARLIER_SEND_LANDED"]);
        expect([moved(1), moved(2)]).toEqual([1, 1]);
      });

      test.each(orders)("also as an earlier version noted it, per step, %s first", async (...order) => {
        const { story, save, retry, said, execute } = await batch();
        execute();
        const { plan, metadata } = save("run-3");
        const record = metadata?.safe?.proposals?.batch;
        const id = `run-3:${record?.safeTxHash}`;
        const entries = plan.map((step) => ({
          ...{ id, runId: "run-3", stepIds: [step.id], chainId: CHAIN, wallet: YOU, holder: SAFE, isPosted: true },
          ...{ tokens: step.inputTokens.map(({ token }) => token), askedAt: 1, hashes: [] },
          safe: { address: SAFE, number: record?.safeNonce, safeTxHash: record?.safeTxHash, isAnyNumber: false },
        }));
        localStorage.setItem("octocash:sends", JSON.stringify({ sends: entries, imported: [id] }));
        story.clearHistory();
        for (const one of ["run-1", "run-2"]) story.save(story.runs.get(one) as ConsolidationState);
        for (const one of order) await retry(one);
        expect(order.map((one) => said(one))).toEqual(["EARLIER_SEND_LANDED", "EARLIER_SEND_LANDED"]);
      });
    });

    test("a new request of a Safe isn't taken for the old one of the same step", async () => {
      const started = start({ kinds: SAFE_KINDS, threshold: 2, will: { rejects: true } });
      const { story, save, chain, run, retry, said, moved, will } = started;
      await run("safe-swap", 1);
      will({});
      await run("safe-swap", 1);
      will({ rejects: true });
      await retry("run-1"); // it takes over the first request of run-2
      chain.executeOther(OTHER);
      chain.mineEmpty(10);
      will({});
      const { safeTxHash } = Object.values(save("run-2").metadata?.safe?.proposals ?? {})[0];
      await retry("run-2");
      await story.execute(withRetry(save("run-2")) as ConsolidationState, safeTxHash);
      const request = [...chain.requests.values()][1];
      expect(chain.requests.size).toBe(2);
      chain.sign(request, OTHER);
      chain.executeRequest(request, OTHER);
      chain.mineEmpty(6);
      await retry("run-1");
      expect([said("run-1"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
    });

    test("a Safe's swap that its own run executed is over, and no other run hears of it", async () => {
      const { story, chain, run, retry, said, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: { rejects: true },
      });
      await run("safe-swap", 2);
      will({});
      await run("safe-swap", 1);
      will({ rejects: true });
      await retry("run-1"); // it takes over what run-2 posted
      expect(openSends().filter(({ isPosted }) => isPosted)).toHaveLength(1);
      will({});
      chain.setThreshold(1);
      await retry("run-2");
      expect([said("run-2"), story.asked > 0, openSends()]).toEqual(["success", true, []]);
    });

    test("what was undone after the person heard of it, and went through in another block, is news again", async () => {
      const { story, chain, run, skip, said, moved, will } = start({ kinds: WALLET_KINDS, will: {} });
      onRequest(story, 2, { rejects: true });
      await run("gas", 1, 2);
      await skip("run-1");
      const [first] = chain.blocks.flatMap(({ txs }) => txs);
      chain.undo(1);
      const again = chain.waiting.find(({ hash }) => hash === first.hash) as Tx;
      vi.setSystemTime(Date.now() + 60_000);
      chain.mineEmpty();
      chain.mine(again);
      chain.mineEmpty(10);
      will({});
      await run("swap", 3); // it spends something else, and looks at that one for its nonce
      expect(said("run-2")).toBe("success");
      await run("gas", 1, 2);
      expect([said("run-3"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
    });

    test("a request without an answer may still go through after its replacement failed", async () => {
      const { save, run, goOn, resume, will } = start({ kinds: WALLET_KINDS, will: { ...PENDING, closes: true } });
      await run("swap", 1);
      await resume("run-1");
      will({ fails: true });
      await goOn("run-1");
      const [{ id, attempt }] = save("run-1").plan;
      expect(attempt?.reverted).toHaveLength(1);
      expect(runOutcome(save("run-1")).steps.get(id)?.mayBeSent).toBe(true);
    });

    test("a nonce that no node shows proves nothing about the earlier ones", async () => {
      const { story, run, retry, will } = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING });
      await run("swap", 1);
      will({ ...PENDING, isVisible: false });
      await run("swap", 1);
      await retry("run-2", true);
      expect(openSends().map(({ isNonceRefused }) => isNonceRefused)).toEqual([undefined, undefined]);
      expect(story.asked).toBe(2);
    });

    test("with the claims lost, nobody takes an equal payment for its own", async () => {
      const { story, run, resume, said, will } = start({
        kinds: WALLET_KINDS,
        will: { closes: true, isVisible: false },
      });
      await run("pay", 1);
      const first = story.runs.get("run-1") as ConsolidationState;
      will({});
      await run("pay", 1);
      story.clearHistory();
      story.save(first);
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      acceptIncomplete();
      const { asked } = story;
      await resume("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", asked]);
    });

    test("a Safe's payment whose number was used when the run started, and isn't any more: it asks", async () => {
      const { chain, run, said, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      chain.executeOther(OTHER);
      vi.mocked(sleep).mockImplementationOnce(async () => {
        chain.undo(1);
        chain.waiting = [];
      });
      will({});
      await run("safe-pay", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      expect(chain.moves()).toEqual([]);
    });
  });

  test.each([false, true])(
    "a node that can't be read doesn't show that something was undone (asked about the same tokens: %s)",
    async (isSame) => {
      const { story, run, said, will } = start({ kinds: SAFE_KINDS, will: { answersLate: true } });
      await run("safe-pay", 1); // its answer had no hash, so its entry stays beside what did the step
      expect(allSends()).toMatchObject([{ isBeside: true }]);
      story.forgetBlocks();
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      for (const one of stored.sends) one.doneBy = { hash: one.doneBy.hash };
      localStorage.setItem("octocash:sends", JSON.stringify(stored));
      will({});
      story.tokens.set(2, isSame ? DAI : USDC);
      story.down.add("nonce");
      await run("safe-pay", 2);
      story.down.clear();
      await run("safe-pay", 3);
      expect(said("run-3")).toBe("success");
    },
  );

  test("two deposits of a smart wallet that were only seen to work later are no news to the next run", async () => {
    const { story, chain, run, retry, said, will } = start({ kinds: SMART_KINDS, will: { mines: false } });
    const mineAll = () => {
      for (const tx of [...chain.waiting]) chain.mineBundle(tx);
    };
    await run("smart-gas", 1, 2);
    mineAll();
    await retry("run-1");
    mineAll();
    await retry("run-1");
    expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    expect(openSends()).toEqual([]);
    will({});
    await run("smart-gas", 3, 4);
    expect(said("run-2")).toBe("success");
  });

  describe("the page is reloaded before it could say what the gate found", () => {
    /** The state with the message is never stored, and nobody sees it. */
    const unseen = async (story: Story, act: () => Promise<unknown>) => {
      const save = story.save.bind(story);
      story.save = (state) => {
        if (state.plan.every(({ status }) => status !== "failed")) return save(state);
        story.closeTab();
        return true;
      };
      await act();
      story.save = save;
    };

    test.each<Kind>(["pay", "swap", "safe-pay"])("%s: what went through is still said", async (kind) => {
      const { story, chain, run, resume, said, moved, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      for (const tx of [...chain.waiting]) chain.mine(tx);
      will({});
      await unseen(story, () => run(kind, 1));
      await resume("run-2");
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test("a step that can't tell what it sent still asks first", async () => {
      const { story, resume, run, said, will } = start({ kinds: SMART_KINDS, will: { closes: true, mines: false } });
      await run("smart-swap", 1);
      will({});
      await unseen(story, () => resume("run-1"));
      await resume("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(story.asked).toBe(1);
    });
  });

  describe("a finished step whose block is undone", () => {
    type Finish = { kind: Kind; threshold?: number };
    /** A run that is done for `wishes`. With co-owners the second one signs, and then you send it. */
    const finished = async ({ kind, threshold = 1 }: Finish, ...wishes: number[]) => {
      const started = start({ kinds: kindsOf(kind), threshold, will: {} });
      const { chain, run, retry, save, said } = started;
      const complete = async (...own: number[]) => {
        const id = await run(kind, ...own);
        if (threshold === 2 && said(id) !== "success") {
          for (const request of chain.requests.values()) chain.sign(request, SECOND);
          await retry(id);
        }
        return id;
      };
      const id = await complete(...wishes);
      expect(save(id).status).toBe("completed");
      return { ...started, complete };
    };
    const reload = () => {
      forgetUnsavedSends();
      forgetUnsavedConsolidations();
    };
    /** `isReplaced`: its wallet is asked to give the new one the same nonce. */
    const CASES: [string, Finish, boolean][] = [
      ["a normal wallet", { kind: "pay" }, true],
      ["a smart wallet", { kind: "smart-pay" }, false],
      ["a Safe with one signature", { kind: "safe-pay" }, true],
      ["a Safe with co-owners", { kind: "safe-pay", threshold: 2 }, false],
      ["a swap", { kind: "swap" }, true],
      ["a swap of a smart wallet", { kind: "smart-swap" }, false],
      ["a swap of a Safe", { kind: "safe-swap" }, true],
      ["a swap of a Safe with co-owners", { kind: "safe-swap", threshold: 2 }, false],
    ];

    test.each(CASES)("%s: the same in a new run doesn't go out beside it", async (_name, how, isReplaced) => {
      for (const then of ["nothing", "clear", "reload", "clear with full storage"]) {
        const { story, run, goOn, said, moved } = await finished(how, 1);
        if (then === "clear with full storage") room = used();
        if (then.startsWith("clear")) expect(story.clearHistory()).toBe(true);
        room = Number.POSITIVE_INFINITY;
        if (then !== "nothing") reload();
        story.undo(1);
        await run(how.kind, 1);
        expect(said("run-2"), then).toBe("EARLIER_SEND_OPEN");
        if (isReplaced) {
          await goOn("run-2");
          expect(said("run-2"), then).toBe("success");
        }
        story.finish();
        expect(moved(1), then).toBe(1);
      }
    });

    test.each(CASES)("%s: while nothing is undone there is no question and no wait", async (_name, how) => {
      const { story, chain, complete, save } = await finished(how, 1);
      const requests = story.asked;
      const node = story.node();
      const getTransactionReceipt = vi.fn(node.getTransactionReceipt);
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getTransactionReceipt } as never);
      const old = chain.mined(save("run-1").plan[0].transactionHash as Hex)?.tx.hash;
      const looks = () => getTransactionReceipt.mock.calls.filter(([{ hash }]) => hash === old).length;
      await complete(2);
      expect(save("run-2").status).toBe("completed");
      expect(story.asked).toBe(requests * 2);
      expect(sleep).not.toHaveBeenCalled();
      expect(openSends()).toEqual([]);
      expect(looks()).toBeGreaterThan(0);
      // It counts for good now: seen once more, and never after that.
      chain.mineEmpty(10);
      getTransactionReceipt.mockClear();
      await complete(3);
      expect(looks()).toBe(1);
      getTransactionReceipt.mockClear();
      await complete(4);
      expect(looks()).toBe(0);
    });

    test("other tokens aren't held up, and nothing is asked about it", async () => {
      const { story, run, said } = await finished({ kind: "pay" }, 1);
      const getPublic = story.node();
      const getBlock = vi.fn(getPublic.getBlock);
      vi.mocked(getPublicClient).mockReturnValue({ ...getPublic, getBlock } as never);
      await run("swap", 2);
      expect(said("run-2")).toBe("success");
      expect(getBlock).not.toHaveBeenCalled();
    });

    test.each(CASES)("%s: mined again in another block it counts once, and that is said", async (_name, how) => {
      const { story, chain, run, said, retry } = await finished(how, 1);
      const requests = story.asked;
      story.undo(1);
      for (const tx of [...chain.waiting]) tx.bundle ? chain.mineBundle(tx) : chain.mine(tx);
      await run(how.kind, 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(story.asked).toBe(requests);
      const { plan } = [...story.runs.values()][0];
      story.agree("run-2", 1, [plan[0].transactionHash as Hex, ...chain.requests.keys()]);
      await retry("run-2", true);
      expect(said("run-2")).not.toBe("EARLIER_SEND_LANDED");
    });

    test("a node that is down doesn't show that it is final", async () => {
      const { story, chain, run, said, retry, moved } = await finished({ kind: "pay" }, 1);
      chain.mineEmpty(1);
      story.down.add("receipt");
      await run("pay", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      story.down.clear();
      story.undo(2);
      await retry("run-2");
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("a node that was down for a moment: its block is still there, so nothing more is asked", async () => {
      const { story, run, said, retry } = await finished({ kind: "pay" }, 1);
      story.down.add("receipt");
      await run("pay", 2);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      story.down.clear();
      await retry("run-2");
      expect(said("run-2")).toBe("success");
      expect(openSends()).toEqual([]);
    });

    test("a node that is behind: it waits for the block, and doesn't take its nonce", async () => {
      const { story, run, said } = await finished({ kind: "pay" }, 1);
      const node = story.node();
      let isBehind = true;
      const missing = (name: string) => Object.assign(new Error("not found"), { name });
      vi.mocked(sleep).mockImplementation(async () => {
        isBehind = false;
      });
      vi.mocked(getPublicClient).mockReturnValue({
        ...node,
        getTransactionReceipt: async (which: { hash: Hex }) => {
          if (isBehind) throw missing("TransactionReceiptNotFoundError");
          return node.getTransactionReceipt(which);
        },
        getBlock: async (which: never) => {
          if (isBehind) throw missing("BlockNotFoundError");
          return node.getBlock(which);
        },
      } as never);
      await run("pay", 2);
      expect(said("run-2")).toBe("success");
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    test("another owner executed it, so your wallet sent nothing", async () => {
      const { story, chain, run, retry, said, moved } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      const [request] = chain.requests.values();
      chain.sign(request, SECOND);
      chain.executeRequest(request, OTHER);
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      expect(story.asked).toBe(0);
      expect(story.clearHistory()).toBe(true);
      story.undo(1);
      await run("safe-pay", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("gas deposits: each of them is remembered, also when only one was undone", async () => {
      const { story, run, retry, said, moved } = await finished({ kind: "gas" }, 1, 2);
      expect(story.clearHistory()).toBe(true);
      story.undo(1);
      await run("gas", 2, 3);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
      expect(moved(2)).toBe(1);
    });

    test.each([1, 2])(
      "an answer that its nonce was used, and it lands again in another block: depth %i",
      async (depth) => {
        const { story, chain, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          will: { answersLate: true },
        });
        await run("swap", 1);
        await retry("run-1");
        expect(said("run-1")).toBe("success");
        will({});
        story.undo(depth);
        for (const tx of [...chain.waiting]) chain.mine(tx);
        await run("swap", 1);
        expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
        expect(moved(1)).toBe(1);
      },
    );

    test.each<[string, Finish, number[]]>([
      ...CASES.map(([name, how]): [string, Finish, number[]] => [name, how, [1]]),
      ["the second deposit of a normal wallet", { kind: "gas" }, [2, 1]],
      ["the second deposit of a smart wallet", { kind: "smart-gas" }, [2, 1]],
    ])("%s: undone and mined again at once, and the list is lost: that is said", async (_name, how, wishes) => {
      const { story, chain, run, retry, said, moved } = await finished(how, ...wishes);
      story.undo(3);
      for (const tx of [...chain.waiting]) tx.bundle ? chain.mineBundle(tx) : chain.mine(tx);
      localStorage.removeItem("octocash:sends");
      story.reload();
      story.isDamaged = true;
      await run(how.kind, 1);
      expect(said("run-2")).toBe("EARLIER_SENDS_UNREADABLE");
      await retry("run-2", true);
      // Without the list the app can't tell for which run another owner's execution counts, so there it asks.
      expect(said("run-2")).toBe(how.threshold === 2 ? "EARLIER_SEND_OPEN" : "EARLIER_SEND_LANDED");
      expect(moved(1)).toBe(1);
    });

    test("a step whose run couldn't be stored as done keeps its block", async () => {
      const { story, run, said, retry } = start({ kinds: WALLET_KINDS, will: {} });
      const send = story.wallet.sendTransaction;
      vi.spyOn(story.wallet, "sendTransaction").mockImplementation((async (request: never) => {
        const hash = await send(request);
        room = used();
        return hash;
      }) as never);
      await run("pay", 1);
      expect(said("run-1")).toBe("success");
      room = Number.POSITIVE_INFINITY;
      expect(finishedSends()).toMatchObject([{ doneBy: { blockHash: expect.any(String) } }]);
      story.down.add("receipt");
      await run("pay", 2);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      story.down.clear();
      vi.mocked(story.wallet.sendTransaction).mockImplementation(send as never);
      await retry("run-2");
      expect(said("run-2")).toBe("success");
    });

    test("one whose run couldn't be stored as done is told after a reload, also when that run is cleared", async () => {
      const { story, run, said, moved } = start({ kinds: WALLET_KINDS, will: {} });
      const send = story.wallet.sendTransaction;
      vi.spyOn(story.wallet, "sendTransaction").mockImplementation((async (request: never) => {
        const hash = await send(request);
        isTooMuch = (key) => key === "octocash:consolidations";
        return hash;
      }) as never);
      await run("pay", 1);
      expect(said("run-1")).toBe("success");
      isTooMuch = undefined;
      story.reload();
      expect(said("run-1")).not.toBe("success");
      expect(story.clearHistory()).toBe(true);
      await run("pay", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(moved(1)).toBe(1);
    });

    test.each(CASES)("%s: an earlier version had forgotten it", async (_name, how, isReplaced) => {
      const { story, run, goOn, said, moved } = await finished(how, 1);
      forgetFinished();
      story.undo(1);
      await run(how.kind, 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      if (isReplaced) {
        await goOn("run-2");
        expect(said("run-2")).toBe("success");
      }
      story.finish();
      expect(moved(1)).toBe(1);
    });

    describe("of an earlier version, so nobody knows its block", () => {
      /** As an earlier version left it: only the record of its run tells that it is done. */
      const imported = async (how: Finish) => {
        const started = await finished(how, 1);
        forgetFinished();
        reload();
        const mineAgain = () => {
          for (const tx of [...started.chain.waiting]) if (!tx.bundle) started.chain.mine(tx);
        };
        return { ...started, mineAgain };
      };
      const WALLETS: [string, Finish][] = [
        ["a normal wallet", { kind: "pay" }],
        ["a Safe", { kind: "safe-pay" }],
        ["a Safe with co-owners", { kind: "safe-pay", threshold: 2 }],
      ];

      test.each(WALLETS.slice(0, 2))("%s: mined again between the look and the wallet", async (_name, how) => {
        const { story, run, goOn, said, mineAgain } = await imported(how);
        const requests = story.asked;
        story.undo(1);
        await run(how.kind, 1);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        const estimate = vi.mocked(estimateGas).getMockImplementation() as typeof estimateGas;
        vi.mocked(estimateGas).mockImplementation(async (...args) => {
          const gas = await estimate(...args);
          mineAgain();
          return gas;
        });
        await goOn("run-2");
        // The question was whether both may go through, so it goes out once, at the next nonce.
        expect([said("run-2"), story.asked]).toEqual(["success", requests + 1]);
      });

      test.each(WALLETS.flatMap(([name, how]) => [false, true].map((isReloaded) => [name, how, isReloaded] as const)))(
        "%s, %o: mined again before the next run (reloaded: %s)",
        async (_name, how, isReloaded) => {
          const { story, run, said, will, mineAgain } = await imported(how);
          story.undo(1);
          will({ rejects: true });
          await run(how.kind, 1);
          expect(said("run-2")).not.toBe("success");
          will({});
          if (isReloaded) reload();
          mineAgain();
          const requests = story.asked;
          await run(how.kind, 1);
          expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
          expect(story.asked).toBe(requests);
        },
      );

      test.each(WALLETS)("%s: mined again minutes later, and nobody looked in between", async (_name, how) => {
        const { story, run, said, mineAgain } = await imported(how);
        const requests = story.asked;
        story.undo(1);
        vi.setSystemTime(Date.now() + 5 * 60_000);
        mineAgain();
        await run(how.kind, 1);
        expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
        expect(story.asked).toBe(requests);
      });

      test.each(WALLETS)("%s: one that was never missing raises no question", async (_name, how) => {
        const { complete, save } = await imported(how);
        for (const wish of [2, 3]) expect(save(await complete(wish)).status).toBe("completed");
        expect(sleep).not.toHaveBeenCalled();
      });

      test("the wallet's answer was unclear, so it stayed open beside its finished step", async () => {
        const { story, run, retry, said, will, chain } = start({ kinds: WALLET_KINDS, will: { answersLate: true } });
        await run("swap", 1);
        await retry("run-1");
        expect(said("run-1")).toBe("success");
        const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
        for (const one of stored.sends) delete one.doneBy?.blockHash;
        localStorage.setItem("octocash:sends", JSON.stringify(stored));
        story.undo(1);
        will({ rejects: true });
        await run("swap", 1);
        will({});
        for (const tx of [...chain.waiting]) chain.mine(tx);
        await run("swap", 1);
        expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
      });
    });

    test("a node that can't give the final block: it stays on the list, without a question", async () => {
      const { story, chain, run, said } = await finished({ kind: "pay" }, 1);
      const before = finishedSends();
      chain.mineEmpty(10);
      const down = async () => {
        throw new Error("the node is down");
      };
      vi.mocked(getPublicClient).mockReturnValue({ ...story.node(), getBlock: down, getBlockNumber: down } as never);
      await run("pay", 2);
      expect(said("run-2")).toBe("success");
      expect(finishedSends()).toContainEqual(before[0]);
    });

    test("a smart wallet that goes by a block that was undone isn't believed", async () => {
      const { story, run, said, moved } = await finished({ kind: "smart-pay" }, 1);
      const status = await story.wallet.getCallsStatus({ id: "bundle-1" });
      story.undo(1);
      vi.spyOn(story.wallet, "getCallsStatus").mockResolvedValue(status);
      await run("smart-pay", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("two that lost their nonce to each other: what takes the first one's place isn't its own", async () => {
      const { story, chain, run, said } = await finished({ kind: "pay" }, 1);
      await run("pay", 1); // the same once more, on purpose
      expect(said("run-2")).toBe("success");
      story.undo(2);
      const [first, second] = chain.waiting;
      chain.waiting = [second];
      // The first one is gone for good, and its nonce goes to something else.
      chain.mine(chain.add({ from: YOU, nonce: first.nonce, to: YOU, data: "0x" }));
      chain.mine(second);
      chain.mineEmpty(10);
      await run("pay", 1);
      // Only the second one went through.
      expect(
        openSends()
          .filter(({ toldHash }) => toldHash)
          .map(({ runId }) => runId),
      ).toEqual(["run-2"]);
    });

    describe("there was no room to store that its run is done, and one of its two deposits is undone", () => {
      const original = vi.mocked(Storage.prototype.setItem).getMockImplementation() as typeof setItem;
      /** The memory of what was sent is small and still fits. */
      const refuseRuns = () =>
        vi.mocked(Storage.prototype.setItem).mockImplementation(function (this: Storage, key, value) {
          if (key === "octocash:consolidations") throw new DOMException("full", "QuotaExceededError");
          original.call(this, key, value);
        });
      const allowRuns = () => void vi.mocked(Storage.prototype.setItem).mockImplementation(original);
      afterEach(allowRuns);
      const halfUndone = async () => {
        const started = start({ kinds: WALLET_KINDS, will: {} });
        const { story, run, save } = started;
        const send = story.wallet.sendTransaction;
        let count = 0;
        const spy = vi.spyOn(story.wallet, "sendTransaction").mockImplementation((async (request: never) => {
          const hash = await send(request);
          if (++count === 2) refuseRuns();
          return hash;
        }) as never);
        await run("gas", 1, 2);
        spy.mockImplementation(send as never);
        expect(save("run-1").status).toBe("completed");
        expect(getSnapshot()["run-1"].status).toBe("completed");
        expect(openSends()).toEqual([]);
        return started;
      };

      test("the other one is still finished", async () => {
        const { story, run, retry, said, moved } = await halfUndone();
        story.undo(1);
        await run("gas", 2);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        await retry("run-2", true);
        expect(said("run-2")).toBe("RUN_NOT_SAVED");
        allowRuns();
        await retry("run-2", true);
        expect(said("run-2")).toBe("success");
        story.finish();
        expect([moved(1), moved(2)]).toEqual([1, 1]);
      });

      test("it isn't closed again once the run can be stored", async () => {
        const { story, chain, run, said } = await halfUndone();
        story.undo(1);
        await run("gas", 2);
        allowRuns();
        for (const tx of [...chain.waiting]) chain.mine(tx);
        await run("gas", 2);
        expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
      });

      test("what is there after all isn't taken for stored as done", async () => {
        const { story, run, said } = await halfUndone();
        story.down.add("receipt");
        await run("gas", 3);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        story.down.clear();
        await run("gas", 3);
        expect(said("run-3")).toBe("RUN_NOT_SAVED");
        expect(openSends()).toEqual([]);
        // After a reload nothing else knows that this step went out.
        reload();
        expect(openSends().map(({ runId }) => runId)).toEqual(["run-1", "run-1"]);
      });
    });

    describe("a run that only this tab saw finish", () => {
      const original = vi.mocked(Storage.prototype.setItem).getMockImplementation() as typeof setItem;
      const allowRuns = () => void vi.mocked(Storage.prototype.setItem).mockImplementation(original);
      afterEach(allowRuns);
      /** Nobody could store that, and then its receipt couldn't be read for a moment. */
      const unseen = async (kind: Kind) => {
        const started = start({ kinds: kindsOf(kind), will: {} });
        const { story, run, said } = started;
        const send = story.wallet.sendTransaction;
        const spy = vi.spyOn(story.wallet, "sendTransaction").mockImplementation((async (request: never) => {
          const hash = await send(request);
          vi.mocked(Storage.prototype.setItem).mockImplementation(function (this: Storage, key, value) {
            if (key === "octocash:consolidations") throw new DOMException("full", "QuotaExceededError");
            original.call(this, key, value);
          });
          return hash;
        }) as never);
        await run(kind, 1);
        spy.mockImplementation(send as never);
        expect(said("run-1")).toBe("success");
        story.down.add("receipt");
        await run(kind, 2);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        story.down.clear();
        return started;
      };

      test.each<[Kind, "a reload" | "the other tab"]>([
        ["pay", "a reload"],
        ["pay", "the other tab"],
        ["swap", "a reload"],
        ["swap", "the other tab"],
        ["safe-pay", "a reload"],
        ["safe-pay", "the other tab"],
      ])("%s, %s: going on with it there doesn't pay again", async (kind, then) => {
        const { story, run, resume, said, moved } = await unseen(kind);
        if (then === "a reload") story.reload();
        else story.switchTab();
        allowRuns();
        expect(said("run-1")).not.toBe("success");
        await run(kind, 3); // looks, and finds it where it was
        await resume("run-1");
        story.finish();
        expect(moved(1)).toBe(1);
      });

      test("nor does the same in a new run there, after the old one is deleted: that it went out is said first", async () => {
        const { story, run, said, moved } = await unseen("pay");
        story.switchTab();
        allowRuns();
        const requests = story.asked;
        await run("pay", 3);
        expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
        expect(story.clearHistory()).toBe(true);
        story.chain.mineEmpty(1);
        expect([story.asked, moved(1)]).toEqual([requests, 1]);
      });

      test.each(["its step was done", "the tab closed before its step was done"])(
        "undone and replaced by the run itself, it is no news to the next one: %s",
        async (when) => {
          const { story, run, resume, goOn, said, moved } = await unseen("swap");
          if (when !== "its step was done") {
            const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
            for (const one of stored.sends) delete one.doneBy;
            localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, imported: [] }));
          }
          story.undo(1);
          story.reload();
          allowRuns();
          await resume("run-1");
          expect(said("run-1")).toBe("SEND_UNCERTAIN");
          story.builds = 0; // the same quote, so the very same calls
          await goOn("run-1"); // takes the nonce of the one that waits again
          expect([said("run-1"), moved(1)]).toEqual(["success", 1]);
          const [first, second] = allSends();
          expect(first.doneBy?.hash).toBe(second.hashes[0]);
          await run("swap", 3);
          expect(said("run-3")).toBe("success");
        },
      );
    });

    test.each([false, true])(
      "a posted batch of two swaps is undone, and a second run executes the same request (History cleared: %s)",
      async (isCleared) => {
        const { story, chain, run, retry, resume, save, said, moved, will } = start({
          kinds: SAFE_KINDS,
          threshold: 2,
          will: {},
        });
        story.builds = 0;
        await run("safe-batch", 1, 2);
        const [request] = chain.requests.values();
        importOldSends(); // as every other run does first
        chain.sign(request, SECOND);
        chain.executeRequest(request, OTHER);
        await retry("run-1");
        expect(save("run-1").status).toBe("completed");
        story.undo(1);
        if (isCleared) expect(story.clearHistory()).toBe(true);
        // The same calls at the same number are the same request. The service doesn't list the old one for a moment.
        vi.mocked(getPendingSafeTxs).mockResolvedValue([]);
        story.builds = 0;
        will({ closes: true });
        await run("safe-batch", 1, 2);
        if (said("run-2") === "EARLIER_SEND_OPEN") await retry("run-2", true); // sent, and the tab closes
        will({});
        expect([...chain.requests.keys()]).toEqual([request.safeTxHash]);
        expect([moved(1), moved(2)]).toEqual([1, 1]);
        chain.mineEmpty(10);
        await resume("run-2");
        expect([said("run-2"), said("run-2", 1)]).toEqual(["success", "success"]);
        story.finish();
        expect([moved(1), moved(2)]).toEqual([1, 1]);
      },
    );

    test.each([false, true])(
      "two runs made the same request, and the second one executed it (History cleared: %s)",
      async (isCleared) => {
        const { story, chain, run, retry, resume, said, moved, will } = start({ kinds: SAFE_KINDS, will: {} });
        await run("safe-pay", 1);
        story.undo(1);
        if (isCleared) story.clearHistory();
        await run("safe-pay", 1);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        will({ closes: true });
        await retry("run-2", true); // mined, and the tab closes before the answer
        will({});
        expect(moved(1)).toBe(1);
        chain.mineEmpty(10);
        await resume("run-2");
        // Nobody can tell which of the two it was, so it asks, and sends nothing.
        expect(said("run-2")).toBe("PAYMENT_UNCERTAIN");
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test("a step that is only half done: the part that went through is open again", async () => {
      const { story, run, goOn, said, moved, will } = start({ kinds: WALLET_KINDS, will: {} });
      let count = 0;
      const send = story.wallet.sendTransaction;
      vi.spyOn(story.wallet, "sendTransaction").mockImplementation(((request: never) => {
        if (++count === 2) will({ rejects: true });
        return send(request);
      }) as never);
      await run("gas", 1, 2);
      expect(moved(1)).toBe(1);
      expect(moved(2)).toBe(0);
      will({});
      expect(story.clearHistory()).toBe(true);
      story.undo(1);
      await run("gas", 1, 2);
      expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
      await goOn("run-2");
      expect(said("run-2")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
      expect(moved(2)).toBe(1);
    });

    test("the one that lost its nonce can be mined instead", async () => {
      const { story, chain, run, retry, goOn, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      will({});
      await retry("run-1"); // only looks
      await goOn("run-1");
      expect(said("run-1")).toBe("success");
      expect(chain.waiting).toHaveLength(1);
      expect(story.clearHistory()).toBe(true);
      const [lost] = chain.waiting;
      story.undo(1);
      expect(chain.mine(lost)).toBe(true);
      chain.mineEmpty(10);
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(moved(1)).toBe(1);
    });

    test("the next step of the same run isn't held up", async () => {
      const { story, save, run } = start({ kinds: WALLET_KINDS, will: {} });
      const node = story.node();
      const getBlock = vi.fn(node.getBlock);
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getBlock } as never);
      await run("two-swaps", 1, 2);
      expect(save("run-1").status).toBe("completed");
      expect(getBlock).not.toHaveBeenCalled();
    });
  });

  describe("a payment that arrived counts as heard only where the page named it", () => {
    /** Two payments wait next to each other, and both arrive. */
    const bothArrive = async (kind: Kind) => {
      const started = start({ kinds: kindsOf(kind), ignoresNonce: true, will: PENDING });
      const { story, chain, run, goOn, said, will } = started;
      await run(kind, 1);
      await run(kind, 2);
      if (said("run-2") === "EARLIER_SEND_OPEN") await goOn("run-2");
      expect(story.asked).toBe(2);
      for (const tx of [...chain.waiting]) tx.bundle ? chain.mineBundle(tx) : chain.mine(tx);
      expect([story.chain.moves().length, chain.waiting]).toEqual([2, []]);
      chain.mineEmpty(10);
      will({});
      return started;
    };
    const paidIn = (state: ConsolidationState) => errorOf(state)?.paidBefore?.map(({ hash }) => hash);

    test.each<[Kind, string, number, "close" | "go on"]>([
      ["pay", "the first one again, and it is closed", 1, "close"],
      ["pay", "the first one again, and it is paid twice on purpose", 1, "go on"],
      ["pay", "another payment", 3, "go on"],
      ["smart-pay", "the first one again, and it is closed", 1, "close"],
      ["smart-pay", "another payment", 3, "go on"],
    ])("%s: %s, and then the second one again: it is still asked about", async (kind, _name, wish, then) => {
      const { story, run, goOn, closeAsPaid, save, said, moved } = await bothArrive(kind);
      const second = story.issuedIn("run-2");
      await run(kind, wish);
      if (then === "close") closeAsPaid("run-3");
      else if (said("run-3") !== "success") await goOn("run-3");
      if (wish === 3) expect(said("run-3")).toBe("success");
      await run(kind, 2);
      expect([said("run-4"), paidIn(save("run-4"))]).toEqual(["EARLIER_SEND_LANDED", second]);
      expect(moved(2)).toBe(1);
    });

    test("a month later it still isn't heard", async () => {
      const { story, run, goOn, said, moved } = await bothArrive("pay");
      await run("pay", 3);
      await goOn("run-3");
      expect(said("run-3")).toBe("success");
      story.clearHistory();
      vi.setSystemTime(Date.now() + 32 * 86_400_000);
      for (const id of ["run-4", "run-5"]) {
        await run("pay", 2);
        expect([id, said(id), moved(2)]).toEqual([id, "EARLIER_SEND_LANDED", 1]);
      }
    });

    test.each<[Kind, boolean]>([
      ["pay", false],
      ["pay", true],
      ["smart-pay", false],
      ["smart-pay", true],
    ])("%s: the list is damaged, and only the page that named it still tells (closed: %s)", async (kind, isClosed) => {
      const { story, run, retry, closeAsPaid, save, said, moved } = await bothArrive(kind);
      story.clearHistory();
      await run(kind, 1);
      expect(paidIn(save("run-3"))).toEqual(story.issuedIn("run-1"));
      if (isClosed) closeAsPaid("run-3");
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      story.reload();
      await run(kind, 1);
      expect(said("run-4")).toBe("EARLIER_SENDS_UNREADABLE");
      await retry("run-4", true);
      expect([said("run-4"), paidIn(save("run-4"))]).toEqual(["EARLIER_SEND_LANDED", story.issuedIn("run-1")]);
      await retry("run-4", true);
      story.agree("run-4", 1, story.issuedIn("run-1"));
      expect([said("run-4"), moved(1)]).toEqual(["success", 2]);
    });

    test("the list is damaged, and two pages named one on another network: it is asked about, and known once", async () => {
      const { story, chain, run, closeAsPaid, retry, save, said, moved, will } = start({
        kinds: ["far-pay", "pay"],
        will: PENDING,
      });
      await run("far-pay", 1);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      will({});
      story.clearHistory();
      for (const id of ["run-2", "run-3"]) {
        await run("pay", 1);
        expect([id, paidIn(save(id))]).toEqual([id, story.issuedIn("run-1")]);
        closeAsPaid(id);
      }
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      story.reload();
      await run("pay", 1);
      await retry("run-4", true);
      expect([said("run-4"), paidIn(save("run-4"))]).toEqual(["EARLIER_SEND_LANDED", story.issuedIn("run-1")]);
      expect(allSends().filter(({ hashes }) => hashes.includes(story.issuedIn("run-1")[0]))).toHaveLength(1);
      expect(moved(1)).toBe(1);
    });

    test("something else went through: one answer is enough for every step of the run", async () => {
      const { story, chain, run, goOn, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 3);
      const planned = story.build("two-swaps", [1, 2], "run-2");
      chain.mine(chain.waiting[0]);
      will({});
      story.wishesOf.set("run-2", { kind: "two-swaps", wishes: [1, 2] });
      await story.execute(planned);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      await goOn("run-2");
      expect([said("run-2"), said("run-2", 1)]).toEqual(["success", "success"]);
    });

    test("the same one once more, in a later run: that one asks too", async () => {
      const { run, goOn, closeAsPaid, save, said, moved } = await bothArrive("pay");
      await run("pay", 1);
      closeAsPaid("run-3");
      await run("pay", 1);
      expect([said("run-4"), paidIn(save("run-4"))?.length]).toEqual(["EARLIER_SEND_LANDED", 1]);
      await goOn("run-4");
      expect([said("run-4"), paidIn(save("run-4"))]).toEqual(["EARLIER_SEND_LANDED", undefined]); // the other payment
      await goOn("run-4");
      expect([said("run-4"), moved(1)]).toEqual(["success", 2]);
    });

    test("closed as paid, and the closed run couldn't be stored: going on with it later asks again", async () => {
      const { story, run, closeAsPaid, retry, save, said, moved } = await bothArrive("pay");
      await run("pay", 1);
      const paused = save("run-3");
      closeAsPaid("run-3");
      story.runs.set("run-3", paused);
      await retry("run-3"); // what is stored is from right after an older tab's Retry
      expect([said("run-3"), paidIn(save("run-3"))]).toEqual(["EARLIER_SEND_LANDED", story.issuedIn("run-1")]);
      expect(moved(1)).toBe(1);
    });

    test.each([true, false])(
      "heard of as something else (with an answer: %s): the payment is still named",
      async (isAnswered) => {
        const { story, run, save, said, moved } = await bothArrive("pay");
        const first = allSends().find((send) => send.runId === "run-1") as OpenSend;
        const { hash = story.issuedIn("run-1")[0], blockHash } = first.doneBy ?? {};
        noteHeard("run-3", [{ id: first.id, hash, blockHash, isLanded: true }], isAnswered);
        await run("pay", 1);
        expect([said("run-3"), paidIn(save("run-3"))]).toEqual(["EARLIER_SEND_LANDED", story.issuedIn("run-1")]);
        expect(moved(1)).toBe(1);
      },
    );

    test("a note of the same transaction as something else, and that was heard: the payment is still named", async () => {
      const { story, run, save, said, moved } = await bothArrive("pay");
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      const first = stored.sends.find((send: OpenSend) => send.runId === "run-1");
      const { pays: _, payment: __, ...other } = first;
      stored.sends.push({ ...other, id: "other", runId: "run-0" });
      localStorage.setItem("octocash:sends", JSON.stringify(stored));
      story.reload();
      const [hash] = story.issuedIn("run-1");
      const block = ((await story.receipt(hash)) as { blockHash: Hex }).blockHash;
      noteHeard("run-0", [{ id: "other", hash, blockHash: block, isLanded: true }], true);
      await run("pay", 1);
      expect([said("run-3"), paidIn(save("run-3"))]).toEqual(["EARLIER_SEND_LANDED", story.issuedIn("run-1")]);
      expect(moved(1)).toBe(1);
    });

    test("two equal ones arrived: the page names both, and then nothing is left to ask", async () => {
      const { story, chain, run, goOn, save, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("pay", 1);
      await run("pay", 1);
      await goOn("run-2");
      for (const tx of [...chain.waiting]) chain.mine(tx);
      chain.mineEmpty(10);
      will({});
      await run("pay", 1);
      expect(paidIn(save("run-3"))).toEqual([...story.issuedIn("run-1"), ...story.issuedIn("run-2")]);
      await goOn("run-3");
      expect(said("run-3")).toBe("success");
    });

    test("something else went through with it: the page names the payment, and says the rest after that", async () => {
      const { story, chain, run, goOn, save, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      story.tokens.set(2, USDC);
      await run("swap", 2);
      await run("pay", 1);
      await goOn("run-2");
      for (const tx of [...chain.waiting]) chain.mine(tx);
      chain.mineEmpty(10);
      will({});
      await run("pay", 1);
      expect([paidIn(save("run-3"))?.length, errorOf(save("run-3"))?.sends?.length]).toEqual([1, 1]);
      await goOn("run-3");
      expect([said("run-3"), paidIn(save("run-3"))]).toEqual(["EARLIER_SEND_LANDED", undefined]);
      await goOn("run-3");
      expect(said("run-3")).toBe("success");
    });
  });

  describe("what a wallet does with nonces", () => {
    /** The person clears the activity of the wallet: it goes by the last block again, while the nodes still have it. */
    const clearActivity = (chain: Story["chain"]) => {
      const forgotten = new Set(chain.waiting.map(({ hash }) => hash));
      const own = chain.nextNonce.bind(chain);
      chain.nextNonce = (wallet: Address) => {
        const all = chain.waiting;
        chain.waiting = all.filter(({ hash }) => !forgotten.has(hash));
        try {
          return own(wallet);
        } finally {
          chain.waiting = all;
        }
      };
    };

    test("only the wallet forgot it, and a node still shows it: no payment goes out twice after that", async () => {
      const { story, chain, run, goOn, said, moved, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      clearActivity(chain);
      will({});
      await run("swap", 1);
      await goOn("run-2");
      expect(said("run-2")).toBe("success");
      will(PENDING);
      await run("pay", 2);
      will({});
      await run("pay", 2);
      expect(said("run-4")).toBe("EARLIER_SEND_OPEN");
      story.finish();
      expect(moved(2)).toBe(1);
    });

    test("the same in one run: after the first yes the next one asks again", async () => {
      const { story, chain, run, retry, goOn, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      clearActivity(chain);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
    });

    // The person cleared the activity of the wallet, and the nodes dropped what was stuck.
    test.each([true, false])(
      "a wallet that forgot its stuck transaction picks that nonce itself: that doesn't show that it obeys (seen before: %s)",
      async (isVisible) => {
        const { story, chain, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          ignoresNonce: true,
          will: { ...PENDING, isVisible },
        });
        await run("swap", 1);
        await retry("run-1");
        expect(said("run-1")).toBe("SEND_UNCERTAIN");
        chain.waiting = [];
        will({});
        await run("swap", 1);
        expect(said("run-2")).toBe("EARLIER_SEND_OPEN");
        await retry("run-2", true);
        expect(said("run-2")).toBe("success");
        will(PENDING);
        await run("pay", 2);
        will({});
        await run("pay", 2);
        story.finish();
        expect(moved(2)).toBe(1);
      },
    );

    test("the same with Retry only: the last two don't both go through without a question", async () => {
      const { story, chain, run, retry, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      chain.waiting = [];
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
      story.finish();
    });

    test("a later one at that nonce doesn't show that the first one had it, when the wallet forgot in between", async () => {
      const { story, chain, run, retry, said, moved, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: { ...PENDING, isVisible: false },
      });
      // Something of the person's own waits at that nonce, so the wallet puts ours at the next one. No node shows either.
      const other = chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run("swap", 1);
      const [first] = chain.waiting.filter((tx) => tx !== other);
      expect(first.nonce).toBe(6);
      chain.waiting = [];
      will({});
      await run("swap", 1);
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      chain.waiting = [first];
      // The person agreed to those two, and not to a third.
      const asked = story.asked;
      await run("swap", 1);
      expect([said("run-3"), story.asked, moved(1)]).toEqual(["EARLIER_SEND_OPEN", asked, 1]);
    });

    test.each<Kind>([
      "swap",
      "two-swaps",
      "multi",
      "gas",
      "bridge",
      "safe-swap",
      "safe-batch",
      "safe-two",
      "safe-bridge",
    ])("%s is stuck: the page says that it waits, and only its own button goes on", async (kind) => {
      const wishes = countOf(kind) === 2 ? [1, 2] : [1];
      const { story, run, retry, save, said, will } = start({
        kinds: kindsOf(kind),
        threshold: 1,
        will: PENDING,
      });
      await run(kind, ...wishes);
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      const { title, message, isWaiting } = errorOf(save("run-1")) ?? {};
      expect([title, isWaiting]).toEqual(["Your transaction is still waiting", true]);
      expect(message).toMatch(/both can go through/);
      const { asked } = story;
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", asked]);
      await retry("run-1", true);
      expect(said("run-1")).toBe("success");
      expect(story.asked).toBeGreaterThan(asked);
    });

    test.each<Kind>(["pay", "far-pay", "safe-pay"])("%s is stuck: Check again and Send again", async (kind) => {
      const { story, run, retry, save, said, will } = start({
        kinds: kindsOf(kind),
        threshold: 1,
        will: PENDING,
      });
      await run(kind, 1);
      will({});
      await retry("run-1");
      expect(errorOf(save("run-1"))).toMatchObject({
        code: "PAYMENT_UNCERTAIN",
        title: "This payment is still waiting",
        isWaiting: true,
      });
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      await story.sendAgain(save("run-1"), 1);
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    test("of two payments one can never be told, and the nonce went to something else: it is sent again", async () => {
      const { story, run, retry, save, said, spendNonce } = start({
        kinds: WALLET_KINDS,
        will: PENDING,
      });
      await run("gas", 1, 2);
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
      spendNonce();
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
    });

    test("it was sent again, and can't be told either: the page doesn't say that nothing was sent", async () => {
      const { story, run, retry, save, said } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["NONCE_IGNORED", 2]);
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
    });

    test("both tries paid the first of two: what is left can't be told, and the page says that nothing was sent", async () => {
      const { story, chain, run, retry, skip, save, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      story.tokens.set(2, USDC);
      await run("multi", 1, 2);
      await retry("run-1");
      await retry("run-1", true);
      expect(story.asked).toBe(2);
      for (const tx of [...chain.waiting]) chain.mine(tx);
      will({});
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
      expect(errorOf(save("run-1"))).toMatchObject({ isRepeated: true, isPartUnknown: true });
      // Skipping the step is the way on.
      await skip("run-1");
      expect([save("run-1").status, story.asked]).toEqual(["partial", 2]);
    });

    test("no node shows it: then the page only says that it can't tell", async () => {
      const { run, retry, save } = start({
        kinds: WALLET_KINDS,
        will: { ...PENDING, isVisible: false },
      });
      await run("swap", 1);
      await retry("run-1");
      expect(errorOf(save("run-1"))).toMatchObject({ code: "SEND_UNCERTAIN", title: "We can't tell if this was sent" });
    });

    test("what an earlier version noted about obeying doesn't count", async () => {
      const { story, run, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      const noted = [`app.first|${YOU}`.toLowerCase()];
      const sends = stored.sends.map((send: OpenSend) => ({ ...send, app: "app.first" }));
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends, obeys: noted, replaces: noted }));
      story.reload();
      will({});
      await run("swap", 1);
      expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
    });

    test.each<[Kind, Kind]>([
      ["pay", "pay"],
      ["pay", "safe-pay"],
      ["safe-pay", "pay"],
      ["smart-pay", "pay"],
    ])(
      "the same payment arrived after all (%s, then %s): that is said, and only a yes to it pays again",
      async (first, second) => {
        const { story, chain, run, save, said, moved, retry, will } = start({ kinds: kindsOf(first), will: PENDING });
        await run(first, 1);
        const [waiting] = chain.waiting;
        chain.mine(waiting);
        chain.mineEmpty(10);
        will({});
        await run(second, 1);
        const error = errorOf(save("run-2"));
        expect([said("run-2"), error?.title]).toEqual(["EARLIER_SEND_LANDED", "This payment already arrived"]);
        expect(error?.paidBefore).toMatchObject([
          { hash: chain.moves()[0].hash, chainId: 1, from: save("run-1").plan[0].inputTokens[0].walletAddress },
        ]);
        expect(error?.paidBefore?.[0].at).toBeGreaterThan(0);
        // Retry is no yes, however often.
        const { asked } = story;
        for (let i = 0; i < 2; i++) await retry("run-2");
        expect([said("run-2"), story.asked, moved(1)]).toEqual(["EARLIER_SEND_LANDED", asked, 1]);
        const closed = withAlreadyPaid(save("run-2")) as ConsolidationState;
        expect(closed).toMatchObject({
          status: "partial",
          payment: { outcome: "not-sent", paidBefore: error?.paidBefore },
        });
        expect(runOutcome(closed).payment?.fate).toBe("not-sent");
        await retry("run-2", true);
        expect([said("run-2"), moved(1)]).toEqual(["success", 2]);
      },
    );

    test.each([
      ["closed as paid", 1],
      ["paid a second time", 2],
    ])("%s: the same payment in a later run asks once more", async (answer, paid) => {
      const { chain, run, retry, closeAsPaid, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      will({});
      await run("pay", 1);
      if (answer === "closed as paid") closeAsPaid("run-2");
      else await retry("run-2", true);
      expect(moved(1)).toBe(paid);
      vi.advanceTimersByTime(1);
      await run("pay", 1);
      expect([said("run-3"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", paid]);
      await retry("run-3", true);
      expect([said("run-3"), moved(1)]).toEqual(["success", paid + 1]);
    });

    test("not closed yet: a later run says it as well", async () => {
      const { chain, run, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      will({});
      await run("pay", 1);
      vi.advanceTimersByTime(1000);
      await run("pay", 1);
      expect([said("run-2"), said("run-3")]).toEqual(["EARLIER_SEND_LANDED", "EARLIER_SEND_LANDED"]);
    });

    test("a swap of the same token that went through isn't called a payment", async () => {
      const { chain, run, save, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      will({});
      await run("swap", 1);
      expect(said("run-2")).toBe("EARLIER_SEND_LANDED");
      expect(errorOf(save("run-2"))?.paidBefore).toBeUndefined();
      expect(errorOf(save("run-2"))?.title).toBe("An earlier transaction went through after all");
    });

    // "in time" and "asked" are controls.
    test.each<[Kind, string]>([
      ["pay", "behind"],
      ["safe-pay", "behind"],
      ["swap", "behind"],
      ["pay", "in time"],
      ["pay", "asked"],
    ])("%s is mined, the answer is that its nonce was used, and one node is %s", async (kind, how) => {
      const { story, run, moved, will } = start({
        kinds: kindsOf(kind),
        ignoresNonce: how !== "asked",
        will: { answersLate: true, hidesNonce: false },
      });
      const read = vi.mocked(getPublicClient).getMockImplementation() as typeof getPublicClient;
      let isBehind = how !== "in time";
      vi.mocked(getPublicClient).mockImplementation((chainId) => {
        const client = read(chainId);
        const getCount = client.getTransactionCount;
        return {
          ...client,
          getTransactionCount: async (args: never) => {
            const count = await getCount(args);
            if (!isBehind || story.asked === 0 || count !== 6) return count;
            isBehind = false;
            will({});
            return 5; // a block behind, once
          },
        } as unknown as typeof client;
      });
      await run(kind, 1);
      story.finish();
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test.each<[Kind, string]>([
      ["pay", "its own nonce"],
      ["swap", "its own nonce"],
      ["safe-pay", "its own nonce"],
      ["safe-swap", "its own nonce"],
      ["pay", "as asked"],
      ["safe-pay", "as asked"],
    ])("%s: the tab closes before the answer, and Resume with a wallet that chooses %s", async (kind, how) => {
      const { story, run, resume, said, moved, will } = start({
        kinds: kindsOf(kind),
        ignoresNonce: how !== "as asked",
        will: { closes: true, neverSends: false, mines: false },
      });
      await run(kind, 1);
      story.reload();
      will({});
      await resume("run-1");
      if (how !== "as asked") expect(said("run-1")).toBe(kind.endsWith("pay") ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN");
      story.finish();
      expect(moved(1)).toBeLessThanOrEqual(1);
    });

    test.each<Kind>(["swap", "pay", "safe-swap", "safe-pay"])(
      "%s: a new run asks, also after the wallet did as asked",
      async (kind) => {
        const { story, run, retry, said, moved, will } = start({
          kinds: kindsOf(kind),
          will: PENDING,
        });
        await run(kind, 1);
        will({});
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
        await retry("run-2", true);
        expect(said("run-2")).toBe("success");
        story.finish();
        expect(moved(1)).toBe(1); // it did use that nonce
        will(PENDING);
        await run(kind, 2);
        will({});
        await run(kind, 2);
        expect(said("run-4")).toBe("EARLIER_SEND_OPEN");
      },
    );

    test("a node that is a moment behind an approval doesn't stop the run", async () => {
      const { story, chain, run, said, will } = start({ kinds: WALLET_KINDS, approves: true, will: {} });
      Object.assign(chain, { lag: 60 }); // Ethereum: longer than the minute that the gate waits
      chain.mineEmpty(60);
      will({});
      const read = vi.mocked(getTransactionCount).getMockImplementation() as typeof getTransactionCount;
      let count = 0;
      vi.mocked(getTransactionCount).mockImplementation((...args) =>
        ++count === 2 ? Promise.resolve(5) : read(...args),
      );
      await run("swap", 1);
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });
  });

  describe("an equal request that waits in the Safe, or an equal payment of another account", () => {
    const SHARED = { kinds: SAFE_KINDS, threshold: 2 };

    test.each<[Kind, string]>([
      ["safe-pay", "The same payment already waits for signatures"],
      ["safe-swap", "A request already waits for signatures"],
    ])("%s: Retry of an older run doesn't post what a later run has waiting", async (kind, title) => {
      const { story, chain, save, run, retry, said, moved, will } = start({ ...SHARED, will: { rejects: true } });
      await run(kind, 1);
      will({});
      await run(kind, 1);
      for (let i = 0; i < 2; i++) {
        await retry("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["EARLIER_SEND_OPEN", 1]);
        const error = errorOf(save("run-1"));
        expect(error).toMatchObject({ title, inSafe: { chainId: CHAIN, address: SAFE } });
        expect(error?.areUntraceable).toBeUndefined(); // "It isn't in my wallet" is no answer to this
      }
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("agreed beside the first payment: that is no yes for one more payment of that run", async () => {
      const { story, chain, save, run, retry, said } = start({
        ...{ kinds: ["pay", "safe-pay"], threshold: 2 },
        will: PENDING,
      });
      await run("pay", 1);
      await run("safe-pay", 1);
      await retry("run-2", true);
      expect([story.asked, chain.requests.size]).toEqual([1, 1]);
      await retry("run-1");
      await story.sendAgain(save("run-1"), 1);
      expect([said("run-1"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      expect(errorOf(save("run-1"))?.title).toBe("The same payment already waits for signatures");
    });

    test("agreed beside the first payment: one that takes its place asks nothing more", async () => {
      const { story, chain, save, run, retry, goOn, said } = start({
        kinds: ["pay", "safe-pay"],
        threshold: 2,
        will: PENDING,
      });
      await run("pay", 1);
      await run("safe-pay", 1);
      await retry("run-2", true);
      expect([story.asked, chain.requests.size]).toEqual([1, 1]);
      await retry("run-1");
      await story.sendAgain(save("run-1"), 1);
      expect([said("run-1"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      expect(new Set(chain.waiting.map(({ nonce }) => nonce))).toEqual(new Set([5]));
    });

    test("a new run asks too, and a second one on purpose stays possible after that one question", async () => {
      const { chain, run, retry, said, moved } = start({ ...SHARED, will: {} });
      await run("safe-pay", 1);
      await run("safe-pay", 1);
      expect([said("run-2"), chain.requests.size]).toEqual(["EARLIER_SEND_OPEN", 1]);
      await retry("run-2", true);
      expect(chain.requests.size).toBe(2);
      for (const request of [...chain.requests.values()].sort((a, b) => a.nonce - b.nonce)) {
        chain.sign(request, OTHER);
        chain.executeRequest(request, OTHER);
      }
      chain.mineEmpty(10);
      for (const id of ["run-1", "run-2"]) await retry(id); // both were agreed to, so neither asks again
      expect([said("run-1"), said("run-2"), moved(1)]).toEqual(["success", "success", 2]);
    });

    test("a payment of another amount doesn't ask", async () => {
      const { chain, run } = start({ ...SHARED, will: {} });
      await run("safe-pay", 1);
      await run("safe-pay", 2);
      expect(chain.requests.size).toBe(2);
    });

    const PAIRS: [Kind, Kind][] = [
      ["pay", "safe-pay"],
      ["safe-pay", "pay"],
      ["pay", "smart-pay"],
      ["smart-pay", "pay"],
      ["safe-pay", "smart-pay"],
    ];
    test.each(PAIRS)("%s can still go through: the same payment as %s asks first", async (first, second) => {
      const { story, save, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run(first, 1);
      will({});
      await run(second, 1);
      expect([said("run-2"), errorOf(save("run-2"))?.title]).toEqual([
        "EARLIER_SEND_OPEN",
        "The same payment may still go through",
      ]);
      expect(moved(1)).toBe(0);
      story.agree("run-2", 1, story.issuedIn("run-1"));
      await retry("run-2", true);
      expect(said("run-2")).not.toBe("EARLIER_SEND_OPEN");
      story.finish();
      expect(moved(1)).toBe(2); // on purpose
    });

    test.each(PAIRS)(
      "%s went through unseen: the same payment as %s says so, and goes out on purpose",
      async (first, second) => {
        const { chain, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
        await run(first, 1);
        chain.mine(chain.waiting[0]);
        chain.mineEmpty(10);
        will({});
        await run(second, 1);
        expect([said("run-2"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
        await retry("run-2", true);
        expect([said("run-2"), moved(1)]).toEqual(["success", 2]);
      },
    );

    test("a request that waits in the Safe, and the same payment from a wallet", async () => {
      const { chain, save, run, said, moved } = start({ ...SHARED, will: {} });
      await run("safe-pay", 1);
      await run("pay", 1);
      expect([said("run-2"), moved(1), chain.requests.size]).toEqual(["EARLIER_SEND_OPEN", 0, 1]);
      expect(errorOf(save("run-2"))?.inSafe?.address).toBe(SAFE);
    });
  });

  describe("a finished transaction that was undone, and its nonce is free again", () => {
    /** Undone, and no node shows it, so the nonce looks unused. */
    const undo = (story: Story) => {
      story.undo(1);
      for (const tx of story.chain.waiting) tx.isVisible = false;
    };
    const UNDONE = "The network undid an earlier transaction";
    const entryOf = (state: ConsolidationState) => toHistoryEntry(state, { connected: [YOU], isRunning: () => false });

    test.each<[Kind, Kind]>([
      ["pay", "swap"],
      ["swap", "pay"],
      ["swap", "swap"],
      ["pay", "pay"],
      ["safe-pay", "swap"],
      ["safe-swap", "pay"],
    ])("%s was undone: a %s asks before it takes its place, and the old run says so", async (first, second) => {
      const { story, save, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: {} });
      await run(first, 1);
      expect(entryOf(save("run-1"))?.status).toBe("completed");
      undo(story);
      will({});
      await run(second, 2);
      const isAlike = first === second;
      expect(said("run-2")).toBe(isAlike ? "EARLIER_SEND_OPEN" : "WOULD_CANCEL_EARLIER");
      if (!isAlike) expect(errorOf(save("run-2"))?.title).toBe(UNDONE);
      const before = entryOf(save("run-1"));
      expect(before?.status).toBe("unsure");
      expect(before?.statusLine).toContain("the network undid it. It may still go through.");
      expect(runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id)?.fate).toBe("unsure");
      await retry("run-2", true);
      expect(said("run-2")).toBe("success");
      const after = entryOf(save("run-1"));
      expect(after?.status).toBe(first.endsWith("pay") ? "not-sent" : "partial");
      expect(after?.statusLine).toContain("the network undid it. Another transaction took its place.");
      story.finish();
      expect([moved(1), moved(2)]).toEqual([0, 1]);
    });

    test("it is the step before in the same run", async () => {
      const { story, save, run, said, moved } = start({ kinds: WALLET_KINDS, will: {} });
      const estimate = vi.mocked(estimateGas).getMockImplementation() as typeof estimateGas;
      let count = 0;
      vi.mocked(estimateGas).mockImplementation(async (...args) => {
        if (++count === 2) undo(story);
        return estimate(...args);
      });
      await run("two-swaps", 1, 2);
      expect([said("run-1", 1), errorOf(save("run-1"), 1)?.title]).toEqual(["WOULD_CANCEL_EARLIER", UNDONE]);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("a claim asks too", async () => {
      const { story, chain, run, said } = start({ kinds: WALLET_KINDS, will: {} });
      await run("swap", 1);
      undo(story);
      const call = { to: ROUTER, data: "0x57ecfd28" as Hex };
      const nextNonce = async () => chain.nonceOf(YOU);
      const asked = claimGate().ask({ chainId: CHAIN, from: YOU, call, nextNonce });
      await expect(asked).rejects.toThrow(WouldCancelError);
      const error = await asked.catch((one) => one);
      expect(createTransactionError(error).title).toBe(UNDONE);
      expect(said("run-1")).toBe("success");
    });

    test("it went through again: the old run says that it is done", async () => {
      const { story, chain, save, run, said } = start({ kinds: WALLET_KINDS, will: {} });
      await run("pay", 1);
      undo(story);
      await run("swap", 2);
      expect(entryOf(save("run-1"))?.status).toBe("unsure");
      chain.mine(chain.waiting[0]);
      await run("pay", 1);
      expect(said("run-3")).toBe("EARLIER_SEND_LANDED");
      expect(entryOf(save("run-1"))?.status).toBe("completed");
    });

    test("one that waited at that nonce looks pending again to a node that is behind: it waits", async () => {
      const { story, run, goOn, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      will({});
      await run("swap", 2);
      await goOn("run-2");
      expect([said("run-2"), story.asked, moved(2)]).toEqual(["success", 2, 1]);
      story.nodeNonce = 5;
      await run("swap", 3);
      expect([said("run-3"), story.asked]).toEqual(["NOT_FINAL", 2]);
    });

    test("nobody can read whether it is still there: it waits, and takes no nonce", async () => {
      const { story, run, said } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      await run("pay", 1);
      undo(story);
      story.down.add("receipt");
      await run("swap", 2);
      expect([said("run-2"), story.asked]).toEqual(["NOT_FINAL", 1]);
    });

    test("it is still there, and the node that gives the nonce is behind: nothing is asked, and the next one is used", async () => {
      const { story, run, said, moved } = start({ kinds: WALLET_KINDS, will: {} });
      await run("pay", 1);
      const read = vi.mocked(getTransactionCount).getMockImplementation() as typeof getTransactionCount;
      vi.mocked(getTransactionCount).mockImplementation(async (...args) => Math.max((await read(...args)) - 1, 5));
      await run("swap", 2);
      expect([said("run-2"), story.asked, moved(1), moved(2)]).toEqual(["success", 2, 1, 1]);
    });
  });

  test("another tab sent it, with no room to save that in the run: this tab doesn't say that it wasn't sent", async () => {
    const { save, run } = start({ kinds: WALLET_KINDS, will: PENDING });
    await run("swap", 1);
    const state = save("run-1");
    const [{ attempt: _, transactionHash: __, retryHints: ___, ...step }] = state.plan;
    const results = { [step.id]: { ...state.results[step.id], transactionHash: undefined } };
    const error = { ...step.error, code: "RUN_NOT_SAVED" } as TransactionStep["error"];
    const older = { ...state, results, plan: [{ ...step, status: "skipped" as const, error }] };
    expect(runOutcome(older).steps.get(step.id)?.mayBeSent).toBe(true);
    localStorage.removeItem("octocash:sends");
    expect(runOutcome(older).steps.get(step.id)?.mayBeSent).toBe(false);
  });

  test("another tab did the step after this one only approved: this tab doesn't say that it wasn't sent", async () => {
    const { save, run } = start({ kinds: WALLET_KINDS, will: {} });
    await run("swap", 1);
    const state = save("run-1");
    expect(state.status).toBe("completed");
    const [{ transactionHash: _, executedAt: __, ...step }] = state.plan;
    const approval = {
      hash: `0x${"ab".repeat(32)}` as Hex,
      isFinalCall: false,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    };
    const attempt = { nonce: 5, startedAt: 1, sent: [approval], isListed: true } as TransactionStep["attempt"];
    const error = { code: "TIMEOUT", title: "", message: "" } as TransactionStep["error"];
    const stale = { ...state, results: {}, plan: [{ ...step, status: "skipped" as const, attempt, error }] };
    expect(runOutcome(stale).steps.get(step.id)?.mayBeSent).toBe(true);
    localStorage.removeItem("octocash:sends");
    expect(runOutcome(stale).steps.get(step.id)?.mayBeSent).toBe(false);
  });

  test("a claim from History asks while the Safe's number was used in a block that can still be undone", async () => {
    const { chain, run, retry, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
    await run("safe-swap", 1);
    const [request] = chain.requests.values();
    chain.sign(request, SECOND);
    will(PENDING);
    await retry("run-1");
    expect(allSends().find((one) => !isPosted(one))?.safe?.isAnyNumber).toBe(false);
    chain.executeOther(OTHER);
    const call = { to: ROUTER, data: "0x57ecfd28" as Hex };
    const claim = () => claimGate().ask({ chainId: CHAIN, from: YOU, call, nextNonce: async () => chain.nonceOf(YOU) });
    expect(createTransactionError(await claim().catch((error) => error)).code).toBe("WOULD_CANCEL_EARLIER");
    chain.mineEmpty(100);
    await expect(claim()).resolves.toMatchObject({ nonce: 5 });
  });

  describe("a claim from History, while a swap waits that never reached the network", () => {
    const waiting = async (isAnswered: boolean) => {
      const started = start({ kinds: WALLET_KINDS, will: isAnswered ? { mines: false, isVisible: false } : {} });
      const { story, chain, run, resume, skip, will } = started;
      if (!isAnswered) will({ closes: true, neverSends: true });
      await run("swap", 1);
      if (!isAnswered) {
        story.reload();
        will({});
        await resume("run-1");
      }
      await skip("run-1");
      chain.mineEmpty(100);
      vi.setSystemTime(Date.now() + 90 * 86_400_000);
      will({});
      const call = { to: ROUTER, data: "0x57ecfd28" as Hex };
      const claim = (answer?: GoOnAnyway) =>
        claimGate(answer).ask({ chainId: CHAIN, from: YOU, call, nextNonce: async () => chain.nonceOf(YOU) });
      const question = async () => createTransactionError(await claim().catch((error) => error));
      return { ...started, claim, question };
    };

    test.each([true, false])("asks, and goes on after the answer (it has a hash: %s)", async (isAnswered) => {
      const { claim, question } = await waiting(isAnswered);
      const error = await question();
      expect([error.code, error.areUntraceable ?? false]).toEqual(["WOULD_CANCEL_EARLIER", !isAnswered]);
      await expect(claim(answerTo(error))).resolves.toMatchObject({ nonce: 5 });
      // That answer was for that claim only.
      expect((await question()).code).toBe("WOULD_CANCEL_EARLIER");
    });

    test.each(["a claim", "a swap of something else"])(
      "%s asks too when the app that sent the swap can have chosen another nonce",
      async (what) => {
        const { story, claim, question, run, said } = await waiting(true);
        noteOwnNonces(YOU);
        if (what === "a claim") {
          const error = await question();
          expect(error.code).toBe("WOULD_CANCEL_EARLIER");
          await expect(claim(answerTo(error))).resolves.toMatchObject({ nonce: 5 });
          return;
        }
        story.tokens.set(2, USDC);
        const asked = story.asked;
        await run("swap", 2);
        expect([said("run-2"), story.asked]).toEqual(["WOULD_CANCEL_EARLIER", asked]);
      },
    );

    test("it isn't in the wallet: never asked again", async () => {
      const { claim, question } = await waiting(false);
      await claim(answerTo(await question(), true));
      await expect(claim()).resolves.toMatchObject({ nonce: 5 });
    });
  });

  describe("what the memory lost or gave away", () => {
    describe("a payment that went out unseen, and then the list of what was sent was lost", () => {
      /** The tab closes after the wallet sent it, so it has no hash. Then the list is damaged as a whole. */
      const lose = async (raw: string, sent: Partial<Will>, between?: (s: ReturnType<typeof start>) => void) => {
        const s = start({ kinds: WALLET_KINDS, will: { closes: true, ...sent } });
        await s.run("pay", 1);
        between?.(s);
        localStorage.setItem("octocash:sends", raw);
        s.story.isDamaged = true;
        s.will({});
        await s.resume("run-1");
        expect(s.said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
        await s.retry("run-1", true);
        return s;
      };
      const DAMAGE = ["{oops", "[]", '{"sends":"gone"}'];

      // Minor 1 of review 5: the yes to "can't tell" sent it a second time.
      test.each(DAMAGE)("%s: what used its nonce shows that it went through, and nothing is asked", async (raw) => {
        const { said, moved, story } = await lose(raw, {});
        expect([said("run-1"), moved(1), story.asked]).toEqual(["success", 1, 1]);
      });

      test.each(DAMAGE)("%s: something else used its nonce, and it still asks", async (raw) => {
        const { said, moved, story } = await lose(raw, { neverSends: true }, ({ spendNonce }) => spendNonce());
        expect([said("run-1"), moved(1), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 0, 1]);
      });

      test.each(DAMAGE)("%s: another run asked for that nonce too, and it still asks", async (raw) => {
        const { said, moved } = await lose(raw, {}, ({ story }) => {
          const other = story.build("pay", [1], "run-2");
          const attempt = { nonce: 5, startedAt: Date.now(), sent: [] };
          story.save({ ...other, status: "paused", plan: [{ ...other.plan[0], status: "failed", attempt }] });
        });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      });

      test.each(DAMAGE)("%s: it failed at its nonce, and it isn't taken for paid", async (raw) => {
        const { said, moved } = await lose(raw, { fails: true });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 0]);
      });

      test.each(DAMAGE)("%s: another run waits for an answer at another nonce, and it still asks", async (raw) => {
        const { said, moved } = await lose(raw, {}, ({ story }) => {
          const other = story.build("pay", [1], "run-2");
          const attempt = { nonce: 6, startedAt: Date.now(), sent: [] };
          story.save({ ...other, status: "paused", plan: [{ ...other.plan[0], status: "failed", attempt }] });
        });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      });

      test.each(DAMAGE)("%s: a run went from History since, and it still asks", async (raw) => {
        const { said, moved } = await lose(raw, {}, ({ story }) => {
          story.save({ ...story.build("pay", [1], "run-2"), status: "completed" });
          removeConsolidationRecord("run-2");
        });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      });
    });

    test("what was told a month ago isn't taken for an equal payment that is still out", async () => {
      const { story, chain, run, retry, closeAsPaid, said, moved, will } = start({
        kinds: WALLET_KINDS,
        will: PENDING,
      });
      await run("pay", 1);
      Object.assign(story, { ignoresNonce: true });
      will({ closes: true, neverSends: false, mines: false, isVisible: false });
      await run("pay", 1);
      await retry("run-2", true); // at the next nonce, and the tab closes before the answer
      Object.assign(story, { ignoresNonce: false });
      will({});
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      await run("pay", 1);
      expect(said("run-3")).toBe("EARLIER_SEND_LANDED"); // run 1's
      closeAsPaid("run-3");
      vi.advanceTimersByTime(1);
      await run("pay", 1);
      expect(said("run-4")).toBe("EARLIER_SEND_LANDED"); // run 1's, in every run that would pay it again
      await retry("run-4", true);
      expect(said("run-4")).toBe("EARLIER_SEND_OPEN"); // run 2's
      story.clearHistory();
      vi.setSystemTime(Date.now() + 32 * 86_400_000);
      await run("pay", 1);
      await retry("run-5", true);
      expect(said("run-5")).toBe("EARLIER_SEND_OPEN");
      expect(moved(1)).toBe(1);
    });

    test("a look notes nothing, also when it finds that it was sped up in the wallet", async () => {
      const { story, chain, run, save, will } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-pay", 1);
      const [tx] = chain.waiting;
      chain.mine(chain.add({ from: YOU, nonce: tx.nonce, to: tx.to, data: tx.data }));
      chain.mineEmpty(chain.lag + 1);
      will({});
      const claims = () => JSON.parse(localStorage.getItem("octocash:sends") as string).claims;
      const before = claims();
      expect(await provenUnpaid(save("run-1"))).toBeNull();
      expect(claims()).toEqual(before);
      await run("safe-pay", 1);
      expect(story.asked).toBe(1);
    });

    test.each([true, false])(
      "somebody else executed an equal payment, and Keep the money was pressed: %s",
      async (isPressed) => {
        const { chain, run, save, said, moved, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
        await run("safe-pay", 1);
        chain.setThreshold(1);
        will(PENDING);
        await run("safe-pay", 1);
        const [request] = chain.requests.values();
        expect(chain.executeRequest(request, OTHER)).toBe(true);
        chain.mineEmpty(10);
        will({});
        if (isPressed) expect(await provenUnpaid(save("run-2"))).toBeNull();
        await run("safe-pay", 1);
        expect([said("run-3"), moved(1)]).toEqual(["EARLIER_SEND_LANDED", 1]);
      },
    );

    describe("a storage that can't be read", () => {
      const deny = () =>
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
          throw new DOMException("denied", "SecurityError");
        });

      test("the page of a run still shows", async () => {
        const { run, save } = start({ kinds: WALLET_KINDS, will: {} });
        await run("swap", 1);
        const denied = deny();
        try {
          expect(runOutcome(save("run-1")).steps.get("w1")).toBeDefined();
        } finally {
          denied.mockRestore();
        }
      });

      test.each<Kind>(["swap", "pay", "safe-pay", "smart-swap"])(
        "%s: nothing is sent, and that is said",
        async (kind) => {
          const { story, run, save, said } = start({ kinds: kindsOf(kind), will: {} });
          const denied = deny();
          try {
            await run(kind, 1);
            expect([said("run-1"), save("run-1").status, story.asked]).toEqual(["RUN_NOT_SAVED", "paused", 0]);
          } finally {
            denied.mockRestore();
          }
        },
      );
    });

    test.each<Kind>(["smart-swap", "smart-pay", "pay", "safe-pay"])(
      "%s: all of it is gone, and History isn't",
      async (kind) => {
        const { story, run, said, will } = start({ kinds: kindsOf(kind), will: { mines: false, isVisible: false } });
        await run(kind, 1);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        will({});
        await run(kind, 1);
        expect(said("run-2")).toBe("EARLIER_SENDS_UNREADABLE");
        expect(story.asked).toBe(1);
      },
    );

    test.each([false, true])(
      "all of it is gone, and then History is cleared: that it is gone is remembered (full storage: %s)",
      async (isFull) => {
        const { story, run, retry, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
        await run("pay", 1);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        if (isFull) room = used();
        expect(story.clearHistory()).toBe(true);
        room = Number.POSITIVE_INFINITY;
        story.reload();
        will({});
        await run("pay", 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        // The payment itself is known again, from the record that was deleted.
        await retry("run-2", true);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
        await retry("run-2", true);
        expect(story.asked).toBe(2);
      },
    );

    test.each<Kind>(["pay", "swap", "safe-pay", "smart-swap"])(
      "%s: after the answer that some may be missing, what the runs still name is asked about",
      async (kind) => {
        const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
        await run(kind, 1);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        will({});
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        await retry("run-2", true);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test.each<[Kind, string]>([
      ...(["smart-gas", "smart-swap", "gas", "swap"] as const).map((kind): [Kind, string] => [kind, "this"]),
      ["smart-gas", "an earlier"],
      ["smart-swap", "an earlier"],
    ])(
      "%s: one that failed, was undone and was sent again is still known from its run (of %s version)",
      async (kind, version) => {
        const { story, chain, run, goOn, said, will } = start({ kinds: kindsOf(kind), will: { fails: true } });
        await run(kind, 1);
        const [{ hash }] = story.issued;
        chain.undo(1);
        will(PENDING);
        for (let turn = 0; turn < 3 && story.asked < 2; turn++) await goOn("run-1");
        expect(story.asked).toBe(2);
        localStorage.removeItem("octocash:sends");
        if (version === "this") story.isDamaged = true;
        else {
          const runs = localStorage.getItem("octocash:consolidations") as string;
          localStorage.setItem("octocash:consolidations", asBefore(runs));
        }
        story.reload();
        await run(kind, 1);
        if (version === "this") {
          expect(said("run-2")).toBe("EARLIER_SENDS_UNREADABLE");
          await goOn("run-2");
        }
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 2]);
        expect(allSends().some((one) => one.hashes.includes(hash))).toBe(true);
      },
    );

    test("a swap that failed, and then an approval that waits: a new run doesn't ask about the swap", async () => {
      const { story, run, retry, said, will } = start({ kinds: SMART_KINDS, isLoose: true, will: { fails: true } });
      await run("smart-swap", 1);
      const [{ hash }] = story.issued;
      story.script = { kinds: SMART_KINDS, isLoose: true, approves: true, will: PENDING };
      for (let turn = 0; turn < 4 && story.asked < 2; turn++) await retry("run-1");
      expect([story.asked, story.issued[1].wishes]).toEqual([2, []]);
      await retry("run-1");
      will({});
      await run("smart-swap", 1);
      expect(said("run-2")).toBe("success");
      expect(allSends().some((one) => one.hashes.includes(hash))).toBe(false);
    });

    test.each<Kind>(["pay", "swap", "safe-pay", "smart-swap"])(
      "%s: after that answer in the run that sent it, another run still asks about it",
      async (kind) => {
        const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
        await run(kind, 1);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        will({});
        await retry("run-1");
        expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
        await retry("run-1", true);
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test.each<Kind>(["pay", "swap", "safe-pay", "smart-swap"])(
      "%s: done a month ago, undone, and the list is gone: after the answer it is asked about",
      async (kind) => {
        const { story, chain, run, retry, said, will } = start({ kinds: kindsOf(kind), will: {} });
        await run(kind, 1);
        expect(said("run-1")).toBe("success");
        chain.undo(1);
        vi.setSystemTime(Date.now() + 31 * 86_400_000);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        will({});
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        await retry("run-2", true);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test.each<Kind>(["pay", "swap", "safe-pay", "smart-swap"])(
      "%s: that answer while the storage is full doesn't lose what the runs still name",
      async (kind) => {
        const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
        await run(kind, 1);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        will({});
        await run(kind, 1);
        expect(said("run-2")).toBe("EARLIER_SENDS_UNREADABLE");
        room = 0;
        await retry("run-2", true);
        expect([said("run-2"), story.asked]).toEqual(["RUN_NOT_SAVED", 1]);
        room = Number.POSITIVE_INFINITY;
        await retry("run-2");
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SEND_OPEN", 1]);
      },
    );

    test("the question didn't fit in the run's record, so after a reload it is no yes", async () => {
      const { story, run, retry, goOn, resume, said } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      isTooMuch = (key, value) => key === "octocash:consolidations" && value.includes("SEND_UNCERTAIN");
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      isTooMuch = undefined;
      story.reload();
      await resume("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await goOn("run-1");
      expect(story.asked).toBe(2);
    });

    test.each([
      ["and is over", true],
      ["and can still go through", false],
    ])(
      "another owner's execution is undone, and the list only has what our own wallet sent for it, %s",
      async (_name, isOver) => {
        const { story, chain, run, retry, said, spendNonce, will } = start({
          kinds: SAFE_KINDS,
          threshold: 2,
          will: {},
        });
        await run("safe-swap", 1);
        const [request] = chain.requests.values();
        chain.sign(request, OTHER);
        will(PENDING);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 1]);
        if (isOver) spendNonce();
        expect(chain.executeRequest(request, OTHER)).toBe(true);
        await retry("run-1");
        expect(said("run-1")).toBe("success");
        const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
        const sends = stored.sends.filter(({ hashes }: OpenSend) => hashes.length > 0);
        expect([stored.sends.length, sends.length]).toEqual([2, 1]);
        localStorage.setItem(
          "octocash:sends",
          JSON.stringify({ ...stored, sends: sends.map((one: OpenSend) => ({ ...one, isRunDone: true })) }),
        );
        chain.undo(1);
        will({});
        await run("safe-swap", 1);
        expect([said("run-2"), chain.requests.size]).toEqual(["EARLIER_SEND_OPEN", 1]);
        expect(story.runs.get("run-2")?.plan[0].error?.sends).toContain(`run-1:${request.safeTxHash}:done`);
      },
    );

    test("a run that only asked for an approval has nothing that can be gone", async () => {
      const { story, run, said, will } = start({ kinds: WALLET_KINDS, approves: true, will: { closes: true } });
      await run("swap", 1);
      story.reload();
      will({});
      await run("pay", 2);
      expect(said("run-2")).toBe("success");
    });
  });

  describe("an equal payment that another run made after this one was planned", () => {
    const PAIRS: [Kind, Kind][] = [
      ["pay", "pay"],
      ["safe-pay", "safe-pay"],
      ["smart-pay", "smart-pay"],
      ["pay", "far-pay"],
    ];
    const HOW = ["rejected, then Retry", "planned, and started later"] as const;
    /** Run-1 or run-9 pays w1, made before run-2 pays it. Then the older one goes on. */
    const older = async (first: Kind, second: Kind, how: (typeof HOW)[number]) => {
      const s = start({ kinds: kindsOf(first), will: how === "rejected, then Retry" ? { rejects: true } : {} });
      let id = "run-1";
      if (how === "rejected, then Retry") await s.run(first, 1);
      else {
        id = "run-9";
        s.story.wishesOf.set(id, { kind: first, wishes: [1] });
        s.story.runs.set(id, s.story.build(first, [1], id));
      }
      s.will({});
      vi.setSystemTime(Date.now() + 60_000);
      expect(s.said(await s.run(second, 1))).toBe("success");
      s.chain.mineEmpty(400);
      vi.setSystemTime(Date.now() + 60_000);
      const next = async () => {
        const state = s.save(id);
        await (state.status === "paused" ? s.retry(id) : s.story.execute(state));
      };
      return { ...s, id, next };
    };

    // 36123877 and the review of round 4: without a question it paid a second time.
    test.each(PAIRS.flatMap(([a, b]) => HOW.map((how) => [a, b, how] as const)))(
      "%s, then %s paid the same: the older one (%s) asks before it pays",
      async (first, second, how) => {
        const s = await older(first, second, how);
        for (let i = 0; i < 2 && s.said(s.id) !== "success"; i++) await s.next();
        expect(s.moved(1)).toBe(1);
      },
    );

    test.each(PAIRS.map(([kind]) => kind))("%s: the question is the one of a payment that arrived", async (kind) => {
      const s = await older(kind, kind, "planned, and started later");
      await s.next();
      if (s.said(s.id) === "SAFE_TX_SUPERSEDED") await s.next();
      expect([s.said(s.id), errorOf(s.save(s.id))?.paidBefore?.length]).toEqual(["EARLIER_SEND_LANDED", 1]);
      expect(s.save(s.id).status).toBe("paused");
    });

    test.each(PAIRS.map(([kind]) => kind))("%s: after Send a second payment it pays again", async (kind) => {
      const s = await older(kind, kind, "planned, and started later");
      await s.next();
      if (s.said(s.id) === "SAFE_TX_SUPERSEDED") await s.next();
      await s.goOn(s.id); // "Send a second payment"
      expect([s.said(s.id), s.moved(1)]).toEqual(["success", 2]);
    });

    test("after Close, it's paid nothing goes out", async () => {
      const s = await older("pay", "pay", "planned, and started later");
      await s.next();
      expect(s.closeAsPaid(s.id).status).not.toBe("paused");
      expect(s.moved(1)).toBe(1);
    });

    test.each(PAIRS.map(([, kind]) => kind))(
      "rent each month: a %s planned after the first one arrived asks nothing",
      async (kind) => {
        const { run, said, moved, story } = start({ kinds: kindsOf(kind), will: {} });
        await run(kind, 1);
        vi.setSystemTime(Date.now() + 30 * 86_400_000);
        const asked = story.asked;
        await run(kind, 1);
        expect([said("run-2"), moved(1), story.asked]).toEqual(["success", 2, asked + 1]);
      },
    );
  });

  describe("a run with nothing in its way", () => {
    test.each<[Kind, number[], number]>([
      ["swap", [1], 1],
      ["two-swaps", [1, 2], 2],
      ["pay", [1], 1],
      ["safe-swap", [1], 1],
      ["safe-batch", [1, 2], 1],
      ["safe-two", [1, 2], 2],
      ["safe-pay", [1], 1],
      ["smart-swap", [1], 1],
      ["smart-pay", [1], 1],
    ])("%s: no question, no wait, and nothing is left to remember", async (kind, wishes, requests) => {
      const { story, save, run } = start({ kinds: kindsOf(kind), will: {} });
      const node = story.node();
      const getBlock = vi.fn(node.getBlock);
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getBlock } as never);
      for (let i = 0; i < 2; i++) {
        // The first run doesn't ask what counts for good.
        expect(getBlock).not.toHaveBeenCalled();
        const id = await run(kind, ...wishes.map((wish) => wish + i * 10));
        expect(save(id).status).toBe("completed");
      }
      expect(story.asked).toBe(requests * 2);
      expect(sleep).not.toHaveBeenCalled();
      // The second one does, because the first spent the same tokens: before its quote, and before the wallet.
      expect(getBlock).toHaveBeenCalledTimes(requests * 2);
      expect(openSends()).toEqual([]);
    });

    test("Retry after the wallet refused asks nothing else", async () => {
      const { story, run, retry, said, will } = start({ kinds: WALLET_KINDS, will: { rejects: true } });
      await run("pay", 1);
      expect(openSends()).toEqual([]);
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      expect(story.asked).toBe(2);
      expect(sleep).not.toHaveBeenCalled();
    });
  });
});

describe("random sequences", () => {
  const { SEED, SEEDS, FROM, MIXED } = process.env;
  const first = Number(SEED ?? FROM ?? 1);
  const lastOf = (count: number) => (SEED === undefined ? first + Number(SEEDS ?? count) - 1 : first);
  const standard: [string, number, boolean] = ["", lastOf(400), false];
  const mixed: [string, number, boolean] = ["mixed ", lastOf(200), true];
  const isShort = SEED === undefined && SEEDS === undefined && MIXED === undefined;

  test.each(isShort ? [standard, mixed] : [MIXED === undefined ? standard : mixed])(
    `no money moves twice unless the person chose it: %sseeds ${first} to %i`,
    { timeout: 0 },
    async (_name, last, isMixed) => {
      const problems: string[] = [];
      for (let seed = first; seed <= last; seed++) {
        const story = new Story(seed, undefined, isMixed);
        try {
          await story.tell();
          if (SEED !== undefined) process.stdout.write(`${story.log.join("\n")}\n`);
        } catch (error) {
          problems.push(
            error instanceof Error && error.message.startsWith("Seed")
              ? error.message
              : `Seed ${seed}: ${(error as Error).stack}\n${story.log.join("\n")}`,
          );
        }
      }
      const summary = problems.map((text) => text.split("\n")[0]).join("\n");
      expect(problems.length, `${problems.length} of ${last - first + 1}\n${summary}\n\n${problems[0] ?? ""}`).toBe(0);
    },
  );
});
