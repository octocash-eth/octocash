// Stories that go through the real executor, against a small model of the chain, the wallet, the Safe and its service
// (chain-model.ts). At the end everything that can still land does, in the worst order. The rules below look only at
// what the model executed. double-sends.test.ts has a fixed one for each known case, and the double-sends-random files
// tell random ones.
import "./double-sends-mocks";

import { parse, stringify } from "superjson";
import {
  type Account,
  type Address,
  type Chain,
  concatHex,
  encodeFunctionData,
  erc20Abi,
  ExecutionRevertedError,
  hashTypedData,
  type Hex,
  type HttpTransport,
  isAddressEqual,
  numberToHex,
  parseEventLogs,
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
} from "./chain-model";
import { makeToken } from "./test-helpers";
import type {
  ConsolidationState,
  FoundSend,
  SafeStepExecution,
  SendAttempt,
  StepResult,
  TransactionError,
  TransactionStep,
} from "~/lib/types";

import { estimateGas, getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { answerOf, withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { getPendingSafeTxs, getSafeTx, proposeSafeTx } from "~/lib/api/safe-transaction-service";
import { executeCCTPBurn } from "~/lib/cctp";
import {
  clearConsolidationRecords,
  forgetUnsavedConsolidations,
  getSnapshot,
  leaveRecordsTab,
  removeConsolidationRecord,
  saveConsolidationRecord,
  storedRecord,
} from "~/lib/consolidation-store";
import { buildDeloraCalls, deriveSwapOutputAmount, executeDeloraSwap, getSwapQuote, simulateCallLogs } from "~/lib/delora";
import { importOldSends, isSameToken, pruneOldSends, removeRuns } from "~/lib/earlier-sends";
import { answerTo, createTransactionError, isQuestion, WouldCancelError } from "~/lib/errors";
import { executeConsolidationPlan, provenUnpaid } from "~/lib/execution";
import { getGasRefuelQuote } from "~/lib/gas-refuel";
import { toHistoryEntry } from "~/lib/history-entry";
import type { GoOnAnyway } from "~/lib/open-sends";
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
} from "~/lib/open-sends";
import { paymentMayBeOut, paymentPause, withAlreadyPaid, withKeptMoney, withSendAgain } from "~/lib/payment-topup";
import { getPublicClient } from "~/lib/public-client";
import { runOutcome } from "~/lib/run-outcome";
import { lookUpStep, stepsToLookUp } from "~/lib/look-up";
import { mayBePosted } from "~/lib/safe";
import { safeExecutionHooks } from "~/lib/send-fate";
import { claimGate } from "~/lib/send-gate";
import { spendPermission } from "~/lib/send-permission";
import { settleProposal } from "~/lib/settle-proposal";
import { sleep } from "~/lib/sleep";

export const finishedSends = () => allSends().filter((send) => stateOf(send) === "done");
/** Takes what is finished out of the stored memory, as an earlier version left it. */
export function forgetFinished(): void {
  const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
  const sends = stored.sends.filter(({ doneBy, isBeside }: OpenSend) => !doneBy || isBeside);
  localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends, imported: [] }));
}

export const YOU = "0x1234567890123456789012345678901234567890" as Address;
// Its signature comes before yours: a Safe only looks at as many as it needs, from the lowest address up.
export const SECOND = "0x0222222222222222222222222222222222222222" as Address;
export const OTHER = "0x3333333333333333333333333333333333333333" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;
export const SAFE = "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa" as Address;
export const RECEIVER = "0x6666666666666666666666666666666666666666" as Address;
export const CHAIN = 1;
/** Base. */
export const FAR_CHAIN = 8453;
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

export type Kind =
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
export const SAFE_KINDS: Kind[] = ["safe-swap", "safe-batch", "safe-two", "safe-pay"];
export const WALLET_KINDS: Kind[] = ["swap", "two-swaps", "multi", "gas", "pay"];
export const SMART_KINDS: Kind[] = ["smart-swap", "smart-multi", "smart-gas", "smart-pay"];
/** Only in the mixed stories: they would change what the numbers of the others stand for. `far` is on a second network. */
export const MORE_KINDS = {
  safe: ["safe-bridge"] as Kind[],
  wallet: ["far-pay", "bridge"] as Kind[],
  smart: ["smart-far-pay", "smart-bridge"] as Kind[],
};
/** `multi` is one step that swaps two tokens, and `gas` one that pays for gas on two networks. */
export const countOf = (kind: Kind) => (/batch|two|multi|gas/.test(kind) ? 2 : 1);
/** A step for several wishes is called "w1+2". */
const idOf = (wishes: number[]) => `w${wishes.join("+")}`;
const wishesOfStep = ({ id }: { id: string }) => id.slice(1).split("+").map(Number);
const isLeft = ({ status }: TransactionStep) => status !== "success" && status !== "skipped";
/** Where the gas for a wish goes, so that both have their own network. */
const GAS_CHAINS = [10, 137];

/** Records of runs as a version without the list saved them. */
const NEW_FIELDS = new Set(["minedIn", "isListed", "alsoSent"]);
export const asBefore = (runs: string) =>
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

/** The browser's storage, as a test wants it. */
export const disk: {
  /** How much fits. */
  room: number;
  /** What doesn't fit, where a test has to choose. */
  isTooMuch?: (key: string, value: string) => boolean;
} = { room: Number.POSITIVE_INFINITY };
export const used = () => Object.entries({ ...localStorage }).reduce((sum, [, value]) => sum + String(value).length, 0);
export const setItem = Storage.prototype.setItem;
vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
  const isFull = used() - (this.getItem(key)?.length ?? 0) + value.length > disk.room;
  if (isFull || disk.isTooMuch?.(key, value)) throw new DOMException("full", "QuotaExceededError");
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
interface LogQuery {
  address: Address;
  /** Only when it looks for transfers. */
  args?: { from?: Address; to?: Address; sender?: Address };
  fromBlock: bigint;
  toBlock: bigint;
}

export interface Will {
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
export interface Script {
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

export class Story {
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
        if (!chain.blocks[Number(number)]) throw new Error("the node is behind: no such block");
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
        const calls = tx.bundle?.calls.map(({ value = 0n, data = "0x" }) => concatHex([numberToHex(value, { size: 32 }), data]));
        return { ...tx, from: realOf(tx.from), input: calls ? concatHex(calls) : tx.data, blockNumber: found ? BigInt(found.block) : null };
      },
      getLogs: async ({ address, args, fromBlock, toBlock }: LogQuery) => {
        if (args?.sender) {
          asked("logs");
          const wallet = this.hereOf(args.sender, network);
          return chain.blocks.flatMap(({ txs }, block) =>
            txs
              .filter((tx) => isHere(tx) && tx.bundle?.account === wallet && block >= Number(fromBlock))
              .map((tx) => ({
                transactionHash: tx.hash,
                blockNumber: BigInt(block),
                args: { success: tx.status === "success" },
              })),
          );
        }
        if (args) {
          asked("logs");
          const blocks = chain.blocks.map(({ txs }, block) => ({ txs, block }));
          return blocks.slice(Number(fromBlock), Number(toBlock) + 1).flatMap(({ txs, block }) =>
            txs.filter(isHere).flatMap((tx) =>
              parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: this.receiptOf(tx, block).logs as never })
                .filter((log) => isAddressEqual(log.address, address))
                .filter((log) => !args.from || isAddressEqual(log.args.from, args.from))
                .filter((log) => !args.to || isAddressEqual(log.args.to, args.to))
                .map((log) => ({ ...log, blockNumber: BigInt(block), transactionHash: tx.hash })),
            ),
          );
        }
        return network === FAR_CHAIN
          ? []
          : chain.blocks[Number(fromBlock)].txs.flatMap(({ logs }) => logs.filter((log) => log.address === SAFE));
      },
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
    disk.room = Number.POSITIVE_INFINITY;
    disk.isTooMuch = undefined;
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
        disk.room = disk.room === Number.POSITIVE_INFINITY ? used() : Number.POSITIVE_INFINITY;
        this.wasFull = true;
        return disk.room < Number.POSITIVE_INFINITY ? "the storage is full" : "the storage has room again";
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
        disk.room === Number.POSITIVE_INFINITY &&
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
    if (raw === null || openSends().length === 0 || disk.room < Number.POSITIVE_INFINITY) return undefined;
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
    if (this.issued.length > 3 || this.hasUndone || this.wasDamaged || disk.room < Number.POSITIVE_INFINITY)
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
        const runsOf = (move: Move) =>
          this.issued
            .filter(({ hash }) => hash === this.rootOf(move.hash) || hash === move.request)
            .map(({ run }) => run);
        const runs = runsOf(later);
        for (const first of found.slice(0, index)) {
          // Whoever plans the same again wants it again. Only within one run it may not happen twice.
          const others = runsOf(first);
          if (runs.length > 0 && others.length > 0 && !runs.some((run) => others.includes(run))) continue;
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

  /** The page of each ended run asks the chain what became of its steps. That is only for show, so it asks no wallet. */
  async lookUp() {
    for (const state of this.runs.values()) {
      for (const step of stepsToLookUp(state)) {
        const { asked } = this;
        const answer = await lookUpStep(step, state, async () => (this.random.chance(0.5) ? this.wallet : undefined))
          // The page looks again when a node is down.
          .catch((error: Error) => ({ kind: /is down|is behind|no such block|no block \d|not found/.test(error.message) ? "down" : `${error.message} ${error.stack}` }) as never);
        if (answer.kind.length > 9) this.problem(`looking up ${step.id} broke: ${answer.kind}`);
        if (this.asked !== asked) this.problem(`looking up ${step.id} asked a wallet`);
        this.answers[answer.kind] = (this.answers[answer.kind] ?? 0) + 1;
        const wishes = wishesOfStep(step);
        if (answer.kind === "sent" && !wishes.every((wish) => this.chain.everMoved.has(wish))) {
          this.problem(`${step.id} of ${state.id} is shown as sent, but it never moved`);
        }
        // Several runs for the same can't be told apart.
        const ran = [...this.wishesOf.values()].filter((one) => one.wishes.some((wish) => wishes.includes(wish))).length;
        const moved = (wish: number) => this.chain.everMoved.has(wish);
        if (answer.kind === "part" && ran === 1 && !this.hasLag && answer.moved.length !== wishes.filter(moved).length &&
          // Of a deposit that nothing remembers, only its receiver tells, and the model has no Gas.zip.
          !(this.isDamaged && answer.moved.length < wishes.length)
        ) {
          const isUndone = wishes.some((wish) => moved(wish) && !this.chain.moves().some((one) => one.wish === wish));
          if (!isUndone) this.problem(`${step.id} of ${state.id} is shown as partly sent, but ${wishes.filter(moved)} moved`);
        }
        // In a run of its own, without lag, the chain has it or it hasn't.
        const isThere = wishes.every((wish) => this.chain.moves().some((one) => one.wish === wish));
        if (answer.kind === "waiting" && isThere && ran === 1 && !this.hasLag) {
          this.problem(`${step.id} of ${state.id} is shown as not sent yet, but it moved`);
        }
        if (answer.kind !== "not-sent") continue;
        // Shown only when it is final, so whatever this run sent for it counts, also what failed or lost its nonce.
        for (const wish of wishes) {
          const own = this.issued.filter((one) => one.run === state.id && one.wishes.includes(wish));
          this.claims.push({ run: state.id, wish, hashes: own.map(({ hash }) => hash), said: "the chain shows it wasn't sent" });
        }
      }
    }
  }
  readonly answers: Record<string, number> = {};
  /** Whether somebody has the pages of ended runs open. */
  isLooking = false;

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
      if (this.isLooking) await this.lookUp();
    }
    this.finish();
  }
}

afterEach(() => {
  disk.room = Number.POSITIVE_INFINITY;
  localStorage.clear();
  forgetUnsavedSends();
  forgetUnsavedConsolidations();
  vi.useRealTimers();
});

/**
 * Tells the random stories from seed `from` to `to`. They are spread over files because each file has its own worker.
 * Many more: `SEEDS=20000 bun run test:unit --run app/lib/double-sends-random-1.test.ts`. Also `FROM=` for the first
 * and `MIXED=1` for mixed ones. One of them again, with what happened: `SEED=123`. Only the first file listens to these.
 */
export function randomStories(from: number, to: number, isMixed: boolean, isLooking = false) {
  const { SEED, SEEDS, FROM, MIXED } = process.env;
  const isChosen = SEED !== undefined || SEEDS !== undefined || FROM !== undefined || MIXED !== undefined;
  const isFirst = from === 1 && !isMixed && !isLooking;
  let [first, last, mixed] = [from, to, isMixed];
  if (isChosen) {
    first = Number(SEED ?? FROM ?? 1);
    mixed = MIXED !== undefined;
    last = SEED === undefined ? first + Number(SEEDS ?? (mixed ? 200 : 400)) - 1 : first;
  }

  test.skipIf(isChosen && !isFirst)(
    `no money moves twice unless the person chose it${isLooking ? ", with looks" : ""}: ${mixed ? "mixed " : ""}seeds ${first} to ${last}`,
    { timeout: 0 },
    async () => {
      const problems: string[] = [];
      const answers: Record<string, number> = {};
      for (let seed = first; seed <= last; seed++) {
        const story = new Story(seed, undefined, mixed);
        story.isLooking = isLooking;
        try {
          await story.tell();
          for (const [kind, count] of Object.entries(story.answers)) answers[kind] = (answers[kind] ?? 0) + count;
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
      // Otherwise the looks prove nothing.
      if (isLooking) for (const kind of ["sent", "not-sent", "waiting", "part"]) expect(answers[kind]).toBeGreaterThan(0);
    },
  );
}
