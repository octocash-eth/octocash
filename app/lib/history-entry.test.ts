// @vitest-environment node
import {
  dai,
  eth,
  firstVersionClaim,
  paidWithSkip,
  payment as paymentRecord,
  consolidation as savedRun,
  toBase,
  usdt,
} from "test/history-records";
import { neverPosted, safePayment, safeRun, waitingRun } from "test/safe-records";
import { makeState, makeStep, makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import { type Address, zeroAddress as ZERO } from "viem";
import { describe, expect, test, vi } from "vitest";
import { type HistoryStatus, STATUS_LABELS, toHistoryEntry } from "./history-entry";
import { withPaid } from "./payment-topup";
import { runOutcome } from "./run-outcome";
import { priceKey } from "./run-record";
import type { SafeWait } from "./safe-wait";
import {
  type ConsolidationState,
  ERROR_CODES,
  type StepAnswer,
  type TokenAmount,
  type TransactionError,
  type TransactionStep,
} from "./types";

const BASE = 8453;
const ARB = 42161;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const WETH_BASE = "0x4200000000000000000000000000000000000006" as Address;
const DAI_BASE = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb" as Address;
const EXTERNAL = "0x9E21000000000000000000000000000000b7D4aa" as Address;
const OTHER = "0x00000000000000000000000000000000000000Aa" as Address;

const ctx = (over: { connected?: Address[]; running?: boolean } = {}) => ({
  connected: over.connected ?? [WALLET],
  isRunning: () => over.running ?? false,
});

const usdc = (units: number, over: Partial<TokenAmount> = {}) => makeToken(USDC_BASE, BigInt(units * 1e6), BASE, over);
const weth = (amount: number) => makeToken(WETH_BASE, BigInt(amount * 1e18), BASE, { symbol: "WETH", decimals: 18 });
const step = (id: string, over: Partial<TransactionStep> & Pick<TransactionStep, "inputTokens" | "outputToken">) =>
  makeStep({ id, chainId: BASE, ...over });
const PRICES = {
  [priceKey({ chainId: BASE, token: USDC_BASE })]: 1,
  [priceKey({ chainId: BASE, token: WETH_BASE })]: 2000,
};
const error = (code: string, title: string) => ({ code, title, message: "", recoverable: true, timestamp: 1 });

/** 0.05 WETH on Base becomes 100 USDC. */
const swap = (over: Partial<TransactionStep> = {}) =>
  step("swap", { inputTokens: [weth(0.05)], outputToken: usdc(100), ...over });
const consolidation = (over: Partial<ConsolidationState> = {}) =>
  makeState({
    sourceTokens: [weth(0.05)],
    destinationToken: usdc(0),
    plan: [swap()],
    prices: PRICES,
    destinationIsOwn: true,
    ...over,
  });

const RECIPIENT_USDC = usdc(500, { walletAddress: EXTERNAL, provenance: "pay" });
const pay = (over: Partial<TransactionStep> = {}) =>
  step("pay", {
    type: "transfer",
    status: "pending",
    inputTokens: [usdc(300), usdc(203.5, { provenance: "swap" })],
    outputToken: RECIPIENT_USDC,
    exactAmount: 500_000_000n,
    ...over,
  });
/** Pays 500 USDC to someone: 300 are in the holding wallet, a swap of WETH brings 203.5. */
const payment = (plan: TransactionStep[], over: Partial<ConsolidationState> = {}) =>
  makeState({
    kind: "payment",
    status: "ready",
    sourceTokens: [weth(0.102), usdc(300)],
    destinationToken: usdc(0),
    payment: { recipient: EXTERNAL, amount: 500_000_000n },
    destinationIsOwn: true,
    plan,
    prices: PRICES,
    ...over,
  });
const paySwap = (over: Partial<TransactionStep> = {}) =>
  step("swap", {
    status: "pending",
    inputTokens: [weth(0.102)],
    outputToken: usdc(203.5, { provenance: "swap" }),
    ...over,
  });

const entryOf = (state: ConsolidationState, c = ctx()) => {
  const entry = toHistoryEntry(state, c);
  if (!entry) throw new Error("no entry");
  return entry;
};

describe("status", () => {
  const stopped = consolidation({
    plan: [
      swap({ status: "success" }),
      step("bridge", {
        type: "bridge",
        status: "failed",
        inputTokens: [usdc(100, { provenance: "swap" })],
        outputToken: usdc(100, { provenance: "bridge" }),
      }),
    ],
  });
  const partialPayment = payment([paySwap({ status: "success" }), pay({ status: "skipped" })], {
    status: "partial",
    payment: { recipient: EXTERNAL, amount: 500_000_000n, outcome: "not-sent" },
  });

  test.each([
    ["executing and running here", { ...stopped, status: "executing" as const }, true, "running", false],
    ["executing and not running", { ...stopped, status: "executing" as const }, false, "paused", true],
    ["paused", { ...stopped, status: "paused" as const }, false, "paused", true],
    ["ready after a retry", { ...stopped, status: "ready" as const }, false, "paused", true],
    ["partial", { ...consolidation(), status: "partial" as const }, false, "partial", false],
    ["partial, payment not sent", partialPayment, false, "not-sent", false],
    ["completed", consolidation(), false, "completed", false],
  ])("%s is %s", (_name, state, running, status, isUnfinished) => {
    const entry = entryOf(state, ctx({ running }));
    expect(entry.status).toBe(status);
    expect(entry.isUnfinished).toBe(isUnfinished);
    // Nothing of these waits in a bridge.
    expect(entry.needsAttention).toBe(false);
    expect(STATUS_LABELS[entry.status]).toBe(
      { running: "In progress", paused: "Paused", partial: "Partial", "not-sent": "Not sent", completed: "Completed" }[
        status as string
      ],
    );
  });

  describe("needs attention only with money to claim", () => {
    const burn = (over: Partial<TransactionStep> = {}) =>
      step("burn", {
        type: "bridge",
        status: "success",
        chainId: 42161,
        inputTokens: [usdc(100, { chainId: 42161 })],
        outputToken: usdc(100, { provenance: "burn" }),
        ...over,
      });
    const claim = (over: Partial<TransactionStep> = {}) =>
      step("claim", {
        type: "claim",
        status: "pending",
        inputTokens: [usdc(100, { provenance: "burn" })],
        outputToken: usdc(100, { provenance: "claim" }),
        ...over,
      });
    const refused = error(ERROR_CODES.USER_REJECTED, "Transaction cancelled");
    const lost = error(ERROR_CODES.SEND_UNCERTAIN, "We can't tell if this was sent");
    test.each([
      ["bridged, the claim is still to come", [burn(), claim()], "paused", true],
      ["bridged, the claim was refused", [burn(), claim({ status: "failed", error: refused })], "paused", true],
      ["the bridge may have been sent", [burn({ status: "failed", error: lost }), claim()], "paused", true],
      ["the bridge was refused", [burn({ status: "failed", error: refused }), claim()], "paused", false],
      ["nothing was sent yet", [burn({ status: "pending" }), claim()], "paused", false],
      ["claimed already", [burn(), claim({ status: "success" }), swap({ status: "failed" })], "paused", false],
      ["over, the claim was skipped", [burn(), claim({ status: "skipped" })], "partial", false],
    ] as const)("%s", (_name, plan, status, expected) => {
      expect(entryOf(consolidation({ plan: [...plan], status })).needsAttention).toBe(expected);
    });
  });

  test("a payment nobody can confirm is not certain, and needs no attention", () => {
    const uncertain = error(ERROR_CODES.PAYMENT_UNCERTAIN, "We can't tell if this payment was sent");
    const entry = entryOf(
      payment([paySwap({ status: "success" }), pay({ status: "skipped", error: uncertain })], { status: "partial" }),
    );
    expect(entry.status).toBe("unsure");
    expect(entry.needsAttention).toBe(false);
    expect(STATUS_LABELS.unsure).toBe("Not confirmed");
    expect(entry.resultCertainty).toBe("unknown");
    expect(entry.statusLine).toBe("Checking if this payment was sent.");
    const looked = (kind: "waiting" | "checking") => entryOf({ ...entry.state, answers: { pay: { kind } } }).statusLine;
    expect(looked("waiting")).toBe("This payment hasn't been sent yet.");
    expect(looked("checking")).toBe("Checking if this payment was sent.");
  });

  test("a payment that had arrived already: this run didn't pay them, whatever else it sent", () => {
    const hash = `0x${"ab".repeat(32)}` as const;
    const paidBefore = [{ id: "a", hash, chainId: 1, from: EXTERNAL, isLanded: true }];
    const ended = { recipient: EXTERNAL, amount: 500_000_000n, outcome: "not-sent" as const, paidBefore };
    const entry = entryOf(
      payment([paySwap({ status: "success" }), pay({ status: "skipped" })], { status: "partial", payment: ended }),
    );
    expect(entry.statusLine).toBe("This run didn't pay them: the same payment had already arrived.");
  });

  test("a finished payment that paid is completed", () => {
    const entry = entryOf(
      payment([paySwap({ status: "success" }), pay({ status: "success" })], {
        status: "completed",
      }),
    );
    expect(entry).toMatchObject({ status: "completed", statusLine: null, transactionHash: "0xhash-pay" });
  });

  test("a payment nobody can confirm still gives the hash it has, to look at", () => {
    const uncertain = error(ERROR_CODES.PAYMENT_UNCERTAIN, "We can't tell if this payment was sent");
    const entry = entryOf(
      payment(
        [paySwap({ status: "success" }), pay({ status: "skipped", error: uncertain, transactionHash: "0xmaybe" })],
        { status: "partial" },
      ),
    );
    expect(entry.status).toBe("unsure");
    expect(entry.transactionHash).toBe("0xmaybe");
  });

  test("the date is when the record was last saved", () => {
    expect(entryOf(consolidation({ updatedAt: 1234 })).finishedAt).toBe(1234);
  });
});

describe("result", () => {
  test("the result is what really arrived, adding up several last steps", () => {
    const dai = makeToken(DAI_BASE, 50n * 10n ** 18n, BASE, { symbol: "DAI", decimals: 18 });
    const state = consolidation({
      sourceTokens: [weth(0.05), dai],
      plan: [
        swap({ outputToken: usdc(100) }),
        step("dai", { inputTokens: [dai], outputToken: usdc(49.5, { provenance: "dai" }) }),
      ],
    });
    const entry = entryOf(state);
    expect(entry.result).toMatchObject({ symbol: "USDC", chainId: BASE, amount: 149_500_000n });
    expect(entry.resultIsActual).toBe(true);
    expect(entry.resultCertainty).toBe("exact");
    expect(entry.sources.map((s) => s.symbol)).toEqual(["WETH", "DAI"]);
  });

  test("a paused payment shows the amount they will receive", () => {
    const entry = entryOf(payment([paySwap({ status: "success" }), pay({ status: "failed" })], { status: "paused" }));
    expect(entry.result).toMatchObject({ amount: 500_000_000n, walletAddress: EXTERNAL, symbol: "USDC" });
    expect(entry.resultIsActual).toBe(false);
    expect(entry.resultCertainty).toBe("exact");
    expect(entry.kind).toBe("payment");
  });

  test("a payment that wasn't sent received nothing", () => {
    const entry = entryOf(
      payment([paySwap({ status: "success" }), pay({ status: "skipped" })], {
        status: "partial",
        payment: { recipient: EXTERNAL, amount: 500_000_000n, outcome: "not-sent" },
      }),
    );
    expect(entry.result.amount).toBe(0n);
    expect(entry.resultIsActual).toBe(true);
  });

  test("the totals are those of runTotals, and have values when prices were saved", () => {
    const entry = entryOf(consolidation());
    expect(entry.hasValues).toBe(true);
    expect(entry.totals.usedUsd).toBeCloseTo(100);
    expect(entry.totals.receivedUsd).toBeCloseTo(100);
  });

  test("an old record that received nothing has no values, with no prices or an empty set", () => {
    for (const prices of [undefined, {}]) {
      const state = consolidation({ prices, status: "partial", plan: [swap({ status: "skipped" })] });
      expect(entryOf(state).hasValues).toBe(false);
    }
  });

  test("an old record has no values", () => {
    const entry = entryOf(consolidation({ prices: undefined }));
    expect(entry.hasValues).toBe(false);
    expect(entry.totals.usedUsd).toBeUndefined();
    expect(entry.totals.receivedUsd).toBeUndefined();
    expect(entry.totals.notMovedUsd).toBeUndefined();
  });
});

describe("owner and recipient", () => {
  test("owner: the saved mark wins, also when that wallet is no longer connected", () => {
    const own = consolidation({ destinationToken: usdc(0, { walletAddress: OTHER }), destinationIsOwn: true });
    expect(entryOf(own, ctx({ connected: [] })).owner).toBe("own");
    const external = consolidation({ destinationToken: usdc(0, { walletAddress: OTHER }), destinationIsOwn: false });
    expect(entryOf(external, ctx({ connected: [OTHER] })).owner).toBe("external");
    expect(entryOf(external).recipient).toBe(OTHER);
  });

  test("owner without a mark: own if connected now, else unknown", () => {
    const state = consolidation({ destinationToken: usdc(0, { walletAddress: OTHER }), destinationIsOwn: undefined });
    expect(entryOf(state, ctx({ connected: [OTHER.toLowerCase() as Address] })).owner).toBe("own");
    expect(entryOf(state, ctx({ connected: [WALLET] })).owner).toBe("unknown");
  });

  test("a payment: the saved mark of the recipient wins, also when that wallet is no longer connected", () => {
    const done = (recipientIsOwn?: boolean) =>
      payment([paySwap({ status: "success" }), pay({ status: "success" })], {
        status: "completed",
        payment: {
          recipient: EXTERNAL,
          amount: 500_000_000n,
          ...(recipientIsOwn === undefined ? {} : { recipientIsOwn }),
        },
      });
    expect(entryOf(done(true), ctx({ connected: [] })).owner).toBe("own");
    expect(entryOf(done(false), ctx({ connected: [EXTERNAL] })).owner).toBe("external");
    expect(entryOf(done(), ctx({ connected: [] })).owner).toBe("unknown");
  });

  test("a payment's recipient is its saved recipient; its mark is the holding wallet's, so it says nothing", () => {
    const state = payment([paySwap({ status: "success" }), pay({ status: "success" })], { status: "completed" });
    expect(entryOf(state, ctx({ connected: [WALLET] }))).toMatchObject({ owner: "unknown", recipient: EXTERNAL });
    expect(entryOf(state, ctx({ connected: [EXTERNAL] })).owner).toBe("own");
  });

  test("a Railgun run shows the 0zk recipient", () => {
    const zk = "0zk1qyexampleexampleexampleexampleexampleexampleexample";
    const state = consolidation({ destinationToken: { ...usdc(0), railgunAddress: zk }, destinationIsOwn: undefined });
    expect(entryOf(state)).toMatchObject({ recipient: zk, owner: "unknown" });
  });
});

describe("sources, chains and wallets", () => {
  test("chains and wallets of the sources, each once", () => {
    const arb = makeToken(USDC_ETHEREUM, 5_000_000n, ARB, { walletAddress: OTHER });
    const state = consolidation({
      sourceTokens: [weth(0.05), usdc(1), arb],
      plan: [swap(), step("t", { inputTokens: [usdc(1), arb], outputToken: usdc(2), type: "bridge" })],
    });
    const entry = entryOf(state);
    expect(entry.chainIds).toEqual([BASE, ARB]);
    expect(entry.wallets).toEqual([WALLET, OTHER]);
    expect(entry.id).toBe("test-state");
    expect(entry.state).toBe(state);
  });
});

describe("statusLine", () => {
  const failedSwap = (code: string, title: string) =>
    consolidation({
      status: "paused",
      plan: [swap({ status: "failed", error: error(code, title) })],
    });

  test("paused: the step that stopped and the title of its error", () => {
    const entry = entryOf(failedSwap(ERROR_CODES.SLIPPAGE_EXCEEDED, "Price changed too much"));
    expect(entry.statusLine).toBe("Swap of WETH on Base: Price changed too much.");
  });

  test("paused: a result that holds the error counts as well", () => {
    const state = failedSwap(ERROR_CODES.RPC_ERROR, "Network error");
    const plan = [{ ...state.plan[0], error: undefined }];
    const results = { swap: { stepId: "swap", status: "failed" as const, chainId: BASE, error: state.plan[0].error } };
    expect(entryOf({ ...state, plan, results }).statusLine).toBe("Swap of WETH on Base: Network error.");
  });

  test("paused without an error says that it stopped", () => {
    const state = consolidation({ status: "executing", plan: [swap({ status: "pending" })] });
    expect(entryOf(state).statusLine).toBe("It stopped before it finished, for example when the tab was closed.");
  });

  test("a run that hasn't started says so", () => {
    const state = consolidation({ status: "ready", plan: [swap({ status: "pending" })] });
    expect(entryOf(state).statusLine).toBe("It hasn't started yet.");
  });

  /** Pays 500: 300 are there, and the swap brings 203.5 (enough arrived) or 150 (less arrived). */
  const shortPayment = (isEnough: boolean, payStatus: "failed" | "skipped") =>
    payment(
      [
        paySwap({ status: "success", outputToken: usdc(isEnough ? 203.5 : 150, { provenance: "swap" }) }),
        pay({
          status: payStatus,
          error: error(ERROR_CODES.PAYMENT_SHORTFALL, "Payment paused"),
          inputTokens: [usdc(300), usdc(isEnough ? 203.5 : 150, { provenance: "swap" })],
        }),
      ],
      { status: payStatus === "failed" ? "paused" : "partial" },
    );

  test.each([
    [true, "failed", "The payment is paused because the wallet now holds less than it needs. Nothing has been sent."],
    [
      false,
      "failed",
      "The payment is paused because less arrived than it needs. Nothing has been sent, and your 450 USDC is in your wallet on Base.",
    ],
    [true, "skipped", "The payment wasn't sent: the wallet now holds less than it needs."],
    [false, "skipped", "The payment wasn't sent: less arrived than it needs."],
  ] as const)("a shortfall, enough arrived: %s, payment %s", (isEnough, payStatus, line) => {
    expect(entryOf(shortPayment(isEnough, payStatus)).statusLine).toBe(line);
  });

  describe("a paused payment that knows what it lacks", () => {
    const lacking = (isEnough: boolean, over: Partial<TransactionStep> = {}) => {
      const state = shortPayment(isEnough, "failed");
      const last = state.plan.length - 1;
      const plan = state.plan.map((step, index) =>
        index === last
          ? { ...step, error: { ...(step.error as TransactionError), missing: 3_195_001n }, ...over }
          : step,
      );
      return entryOf({ ...state, plan }).statusLine;
    };

    test("less arrived: how much is missing, rounded up, and where the money is", () => {
      expect(lacking(false)).toBe(
        "You need 3.20 USDC more. Nothing has been sent, and your 450 USDC is in your wallet on Base.",
      );
    });

    test("enough arrived: the wallet holds less, so it doesn't say how much is there", () => {
      expect(lacking(true)).toBe(
        "You need 3.20 USDC more, because the wallet now holds less than it needs. Nothing has been sent.",
      );
    });

    test("an earlier try that may be out: never 'Nothing has been sent'", () => {
      const line = lacking(false, { transactionHash: `0x${"a".repeat(64)}` });
      expect(line).toBe(
        "You need 3.20 USDC more. We can't tell if an earlier try was sent. Your 450 USDC is in your wallet on Base.",
      );
    });
  });

  describe("partial says which tokens weren't moved", () => {
    const slipped = error(ERROR_CODES.SLIPPAGE_EXCEEDED, "The price moved too much");

    test("one token: why, and where it stayed", () => {
      const state = savedRun({
        status: "partial",
        sourceTokens: [usdt(640), dai(512.33)],
        plan: [
          ...toBase("u", usdt(640), 639.5),
          ...toBase("d", dai(512.33), 511, { status: "skipped", error: slipped }),
        ],
      });
      expect(entryOf(state).statusLine).toBe(
        "512.33 DAI wasn't moved: The price moved too much. It stayed in your wallet on Polygon.",
      );
    });

    test("several: no reason, because it may not be the same for all", () => {
      const state = savedRun({
        status: "partial",
        sourceTokens: [usdt(640), dai(512.33), eth(0.5)],
        plan: [
          ...toBase("u", usdt(640), 639.5),
          ...toBase("d", dai(512.33), 511, { status: "skipped", error: slipped }),
          ...toBase("e", eth(0.5), 1497, { status: "skipped" }),
        ],
      });
      expect(entryOf(state).statusLine).toBe("512.33 DAI and 0.5 ETH weren't moved. They stayed in your wallets.");
    });

    test("money that left its wallet isn't called 'not moved'", () => {
      const [burn, claim] = toBase("u", usdt(640), 639.5);
      const state = savedRun({
        status: "partial",
        sourceTokens: [usdt(640)],
        plan: [burn, { ...claim, status: "skipped", error: error(ERROR_CODES.TIMEOUT, "Transaction took too long") }],
      });
      expect(entryOf(state).statusLine).toBe("Claim of USDC on Base: checking if it was sent.");
      const looked = (answer: StepAnswer) => entryOf({ ...state, answers: { [claim.id]: answer } }).statusLine;
      expect(looked({ kind: "waiting" })).toBe("Claim of USDC on Base: it hasn't been sent yet.");
      expect(looked({ kind: "part", moved: [] })).toBe("Claim of USDC on Base: some of it hasn't been sent yet.");
      expect(looked({ kind: "not-sent" })).toBe("1 step was skipped.");
    });
  });

  test("a run that was tried and is ready again has stopped, whatever made it ready", () => {
    const said = "It stopped before it finished, for example when the tab was closed.";
    const ready = (over: Partial<TransactionStep>, state: Partial<ConsolidationState> = {}) =>
      entryOf(consolidation({ status: "ready", plan: [swap({ status: "pending", ...over })], ...state })).statusLine;
    expect(ready({ status: "skipped" })).toBe(said);
    expect(ready({ attempt: { startedAt: 1, sent: [] } })).toBe(said);
    expect(ready({ transactionHash: "0xabc" })).toBe(said);
    expect(ready({ earlierTries: [{ at: 1, hashes: [], sameNonce: false }] })).toBe(said);
    expect(ready({ retryHints: { nonce: 1, maxFeePerGas: 1n } })).toBe(said);
    expect(ready({}, { results: { swap: { stepId: "swap", status: "failed", chainId: BASE } } })).toBe(said);
    const tried = payment([paySwap({ status: "success" }), pay()], {
      status: "ready",
      payment: { recipient: EXTERNAL, amount: 500_000_000n, earlierTries: [{ at: 1, hashes: [], sameNonce: true }] },
    });
    expect(entryOf(tried).statusLine).toBe(said);
  });

  test("running names the phase that is going on", () => {
    const state = consolidation({ status: "executing", plan: [swap({ status: "executing" })] });
    expect(entryOf(state, ctx({ running: true })).statusLine).toBe("Swapping.");
  });

  test("running doesn't name a step that was skipped; nothing executing means the next one is being prepared", () => {
    const state = consolidation({
      status: "executing",
      plan: [swap({ status: "skipped" }), swap({ id: "s2", status: "pending" })],
    });
    expect(entryOf(state, ctx({ running: true })).statusLine).toBe("Preparing the next step.");
  });

  test("a gas top-up names the chains it tops up, not the chain it is paid from", () => {
    const topUp = (type: "gas-topup" | "gas-topup-wait", error_?: TransactionError) =>
      consolidation({
        status: "paused",
        plan: [
          step("gas", {
            type,
            status: "failed",
            chainId: BASE,
            inputTokens: [makeToken(ZERO, 1n, BASE, { symbol: "ETH", decimals: 18 })],
            outputToken: makeToken(ZERO, 1n, ARB, { symbol: "ETH", decimals: 18 }),
            gasTopUpDestinations: [{ chainId: ARB, address: WALLET, amountWei: "1" }],
            error: error_ ?? error(ERROR_CODES.GAS_TOPUP_TIMEOUT, "Gas delivery timed out"),
          }),
        ],
      });
    expect(entryOf(topUp("gas-topup-wait")).statusLine).toBe(
      "Waiting for gas on Arbitrum One: Gas delivery timed out.",
    );
    expect(entryOf(topUp("gas-topup")).statusLine).toBe("Gas top-up to Arbitrum One: Gas delivery timed out.");
  });

  test("partial without an error: which token stayed, or how many steps were skipped when money moved", () => {
    const unmoved = consolidation({ status: "partial", plan: [swap({ status: "skipped" })] });
    expect(entryOf(unmoved).statusLine).toBe("0.05 WETH wasn't moved. It stayed in your wallet on Base.");

    const [burn, claim] = toBase("u", usdt(640), 639.5);
    const skipped = { ...claim, status: "skipped" as const };
    const halfway = savedRun({ status: "partial", sourceTokens: [usdt(640)], plan: [burn, skipped] });
    expect(entryOf(halfway).statusLine).toBe("1 step was skipped.");
  });

  test("not sent says why when the payment's error is known", () => {
    const rejected = payment(
      [
        paySwap({ status: "success" }),
        pay({ status: "skipped", error: error(ERROR_CODES.USER_REJECTED, "Transaction cancelled") }),
      ],
      { status: "partial" },
    );
    expect(entryOf(rejected).statusLine).toBe("The payment wasn't sent: Transaction cancelled.");
    const plain = payment([paySwap({ status: "success" }), pay({ status: "skipped" })], { status: "partial" });
    expect(entryOf(plain).statusLine).toBe("The payment wasn't sent.");
  });

  test("completed has no line", () => {
    expect(entryOf(consolidation()).statusLine).toBeNull();
  });
});

describe("records that can't be read", () => {
  test("a damaged record gives null", () => {
    expect(toHistoryEntry({} as never, ctx())).toBeNull();
    expect(toHistoryEntry(null as never, ctx())).toBeNull();
    expect(toHistoryEntry({ ...consolidation(), plan: "x" } as never, ctx())).toBeNull();
    expect(toHistoryEntry({ ...consolidation(), sourceTokens: undefined } as never, ctx())).toBeNull();
    expect(toHistoryEntry({ ...consolidation(), status: "gone" } as never, ctx())).toBeNull();
    expect(toHistoryEntry({ ...consolidation(), destinationToken: undefined } as never, ctx())).toBeNull();
  });

  test("a payment record without its payment step or recipient gives null", () => {
    expect(toHistoryEntry({ ...consolidation(), kind: "payment" }, ctx())).toBeNull();
    const state = payment([paySwap({ status: "success" }), pay({ status: "success" })], { status: "completed" });
    expect(toHistoryEntry({ ...state, payment: undefined }, ctx())).toBeNull();
  });

  test("a failure of isRunning is not hidden", () => {
    const throwing = {
      ...ctx(),
      isRunning: () => {
        throw new Error("no run lock");
      },
    };
    expect(() => toHistoryEntry({ ...consolidation(), status: "executing" }, throwing)).toThrow("no run lock");
  });

  test("a record that can't be read says so in the console", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    toHistoryEntry(
      { ...consolidation(), id: "abc", plan: [{ id: "x", inputTokens: [{}], outputToken: {} }] } as never,
      ctx(),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("abc"), expect.anything());
    warn.mockRestore();
  });

  test("a step that can't be read gives null and never throws", () => {
    const broken = { ...consolidation(), plan: [{ id: "x", type: "swap", status: "success" }] };
    expect(() => toHistoryEntry(broken as never, ctx())).not.toThrow();
    expect(toHistoryEntry(broken as never, ctx())).toBeNull();
  });

  test("a record of the first version, without prices, kind, destinationIsOwn or accounts, still shows", () => {
    const {
      prices: _prices,
      destinationIsOwn: _own,
      kind: _kind,
      accounts: _accounts,
      ...old
    } = consolidation({ kind: "consolidation", accounts: {} });
    const entry = entryOf(old, ctx({ connected: [WALLET] }));
    expect(entry).toMatchObject({ kind: "consolidation", status: "completed", hasValues: false, owner: "own" });
    expect(entry.result.amount).toBe(100_000_000n);
  });
});

describe("records of the first version", () => {
  const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
  /** Until 2025-10-15 planning saved every attestation and claim without inputs. */
  const crossChain = (status: ConsolidationState["status"], claim: Partial<TransactionStep> = {}) => {
    const source = makeToken(ARB_USDC, 100_000_000n, ARB);
    const arrived = usdc(100, { provenance: "bridge" });
    return makeState({
      status,
      sourceTokens: [source],
      destinationToken: usdc(0),
      plan: [
        step("bridge", { type: "bridge", chainId: ARB, inputTokens: [source], outputToken: arrived }),
        step("att", { type: "attestation", inputTokens: [] as never, outputToken: arrived }),
        step("claim", { type: "claim", inputTokens: [] as never, outputToken: usdc(100), ...claim }),
      ],
    });
  };

  test("a finished cross-chain run shows, and says what it received", () => {
    const entry = entryOf(crossChain("completed"));
    expect(entry).toMatchObject({ status: "completed", hasValues: false });
    expect(entry.result.amount).toBe(100_000_000n);
  });

  test.each(["failed", "skipped"] as const)(
    "a run that stopped at a claim without inputs shows (%s)",
    (claimStatus) => {
      const failed = error(ERROR_CODES.TIMEOUT, "Transaction took too long");
      const entry = entryOf(crossChain("paused", { status: claimStatus, error: failed }));
      expect(entry.status).toBe("paused");
      if (claimStatus === "failed") expect(entry.statusLine).toBe("Claim of USDC on Base: Transaction took too long.");
    },
  );
});

describe("a paid payment is completed, whatever was skipped", () => {
  test("as the executor saves it", () => {
    const state = paidWithSkip();
    expect(state.status).toBe("partial");
    const entry = entryOf(state);
    expect(entry).toMatchObject({ status: "completed", statusLine: null, needsAttention: false, resultIsActual: true });
    expect(entry.result.amount).toBe(2_000_000_000n);
    // What the skipped step didn't use is still known.
    expect(runOutcome(entry.state).sources.map(({ token, kept }) => [token.symbol, kept])).toEqual([
      ["USDC", 0n],
      ["USDT", 0n],
      ["DAI", 10n ** 19n],
    ]);
  });

  test("as withPaid saves it, when the person said that it was sent", () => {
    const done = paidWithSkip();
    const unsure = error(ERROR_CODES.PAYMENT_UNCERTAIN, "We can't tell if this payment was sent");
    const state = withPaid(
      {
        ...done,
        status: "paused",
        plan: done.plan.map((s) => (s.id === "pay" ? { ...s, status: "failed" as const, error: unsure } : s)),
        results: { ...done.results, pay: { stepId: "pay", status: "failed", chainId: BASE, error: unsure } },
        payment: { recipient: EXTERNAL, amount: 2_000_000_000n },
      },
      `0x${"a".repeat(64)}`,
    );
    expect(state?.status).toBe("partial");
    expect(entryOf(state as ConsolidationState)).toMatchObject({
      status: "completed",
      statusLine: null,
      transactionHash: `0x${"a".repeat(64)}`,
    });
  });

  test("also when the tab closed right after the payment, before the run was saved as over", () => {
    const entry = entryOf({ ...paymentRecord(), status: "executing" });
    expect(entry).toMatchObject({ status: "completed", needsAttention: false, resultIsActual: true });
    expect(entryOf({ ...paymentRecord(), status: "executing" }, ctx({ running: true })).status).toBe("running");
  });

  test("a consolidation with a skipped step stays partial", () => {
    const state = consolidation({ status: "partial", plan: [swap(), swap({ id: "s2", status: "skipped" })] });
    expect(entryOf(state).status).toBe("partial");
  });
});

describe("damaged fields", () => {
  /** A record to break: nothing about its shape is checked. */
  type Loose = ReturnType<typeof JSON.parse>;
  type Change = (record: Loose) => void;
  /** A copy with one thing broken. */
  const broken = (record: ConsolidationState, change: Change) => {
    const copy = structuredClone(record);
    change(copy);
    return copy;
  };
  const quiet = <T>(run: () => T): T => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      return run();
    } finally {
      warn.mockRestore();
    }
  };
  const burn = (record: Loose) => record.plan[0];

  const tokens: [name: string, tokenOf: (record: Loose) => Loose][] = [
    ["source", (record) => record.sourceTokens[0]],
    ["result", (record) => record.destinationToken],
    ["step input", (record) => burn(record).inputTokens[0]],
    ["step output", (record) => burn(record).outputToken],
  ];
  const fields: [field: string, value: unknown][] = [
    ["symbol", undefined],
    ["symbol", null],
    ["symbol", 5],
    ["decimals", undefined],
    ["decimals", "6"],
    ["decimals", -1],
    ["decimals", 1.5],
    ["decimals", Number.NaN],
    ["chainId", undefined],
    ["chainId", "8453"],
    ["token", undefined],
    ["token", "0x12"],
    ["walletAddress", undefined],
    ["walletAddress", "me"],
    ["name", 5],
  ];
  const cases = tokens.flatMap(([name, tokenOf]) =>
    fields.map(([field, value]) => [`${name} ${field}`, value, tokenOf, field] as const),
  );
  test.each(cases)("%s is %s: left out", (_name, value, tokenOf, field) => {
    const state = broken(savedRun(), (record) => {
      tokenOf(record)[field] = value;
    });
    expect(quiet(() => toHistoryEntry(state, ctx()))).toBeNull();
  });

  const others: [name: string, record: ConsolidationState, change: Change][] = [
    [
      "a negative gas delivery threshold",
      savedRun(),
      (r) => (r.metadata = { gasRefuels: [{ requiredBalanceWei: "-1" }] }),
    ],
    ["a non-string gas step ID", savedRun(), (r) => (r.metadata = { gasRefuels: [{ stepId: 5 }] })],
    ["a source without an amount", savedRun(), (r) => delete r.sourceTokens[0].amount],
    ["a step's input without an amount", savedRun(), (r) => delete burn(r).inputTokens[0].amount],
    ["a step's output without an amount", savedRun(), (r) => delete burn(r).outputToken.amount],
    ["a step without a chain", savedRun(), (r) => delete burn(r).chainId],
    ["a step without an id", savedRun(), (r) => delete burn(r).id],
    ["a step without a status", savedRun(), (r) => delete burn(r).status],
    ["a step that is null", savedRun(), (r) => r.plan.push(null)],
    ["a source that is null", savedRun(), (r) => r.sourceTokens.push(null)],
    ["a result whose hash is a number", savedRun(), (r) => (Object.values<Loose>(r.results)[0].transactionHash = 1)],
    ["a result without its amount", savedRun(), (r) => delete Object.values<Loose>(r.results)[0].actualOutput.amount],
    ["updatedAt is NaN", savedRun(), (r) => (r.updatedAt = Number.NaN)],
    ["updatedAt isn't a date", savedRun(), (r) => (r.updatedAt = 1e20)],
    ["a step's earlier tries without hashes", savedRun(), (r) => (burn(r).earlierTries = [{ at: 1 }])],
    ["earlier tries without hashes", paymentRecord(), (r) => (r.payment.earlierTries = [{ at: 1 }])],
    ["a done payment without its amount", paymentRecord(), (r) => delete r.payment.amount],
    ["an unsent payment without its amount", paymentRecord("not-sent"), (r) => delete r.payment.amount],
    ["a payment whose recipient isn't an address", paymentRecord(), (r) => (r.payment.recipient = "0x1")],
  ];
  test.each(others)("%s: left out", (_name, record, change) => {
    expect(quiet(() => toHistoryEntry(broken(record, change), ctx()))).toBeNull();
  });

  const optional: [name: string, record: ConsolidationState, change: Change][] = [
    ["a result's hash", savedRun(), (r) => (Object.values<Loose>(r.results)[0].transactionHash = null)],
    ["a result's output", savedRun(), (r) => (Object.values<Loose>(r.results)[0].actualOutput = null)],
    ["a result", savedRun(), (r) => (r.results[burn(r).id] = null)],
    [
      "a step's hash, error and attempt",
      savedRun(),
      (r) =>
        Object.assign(burn(r), {
          transactionHash: null,
          error: null,
          attempt: null,
          retryHints: null,
          earlierTries: null,
        }),
    ],
    [
      "a token's name and provenance",
      savedRun(),
      (r) => Object.assign(r.sourceTokens[0], { name: null, provenance: null }),
    ],
    ["the prices", savedRun(), (r) => (r.prices = null)],
    [
      "the kind, accounts, payment and metadata",
      savedRun(),
      (r) => Object.assign(r, { kind: null, accounts: null, payment: null, metadata: null }),
    ],
    ["whose the destination is", savedRun(), (r) => (r.destinationIsOwn = null)],
    [
      "a payment's outcome and earlier tries",
      paymentRecord(),
      (r) => Object.assign(r.payment, { outcome: null, earlierTries: null, recipientIsOwn: null }),
    ],
  ];
  test.each(optional)("%s is null: shows as if it was never saved", (_name, record, change) => {
    const entry = entryOf(broken(record, change));
    expect(entry.status).toBe("completed");
    expect(entry.result.amount).toBe(record.payment ? 2_000_000_000n : 3_899_500_000n);
  });

  test("null for whose it is means that nobody knows, not that it is external", () => {
    const state = broken(savedRun(), (record) => {
      record.destinationIsOwn = null;
    });
    expect(entryOf(state, ctx({ connected: [] })).owner).toBe("unknown");
  });

  test("a whole record is passed on as it is", () => {
    const state = savedRun();
    expect(entryOf(state).state).toBe(state);
  });

  test.each([
    ["the first version", firstVersionClaim({ status: "success" })],
    ["the first version, stopped", firstVersionClaim({ status: "pending" })],
    ["a consolidation", savedRun()],
    ["a payment", paymentRecord()],
    ["a payment that is short", paymentRecord("short")],
    ["a payment that wasn't sent", paymentRecord("not-sent")],
    ["a payment nobody can confirm", paymentRecord("unsure")],
  ])("%s still shows", (_name, state) => {
    expect(toHistoryEntry(state, ctx())).not.toBeNull();
  });

  test("the fields that only the first version saved don't matter", () => {
    const old = broken(firstVersionClaim({ status: "success" }), (record) => {
      record.hasSubsequentExecution = false;
      for (const s of record.plan)
        Object.assign(s, { dependsOn: [], partialDependency: false, adaptedFrom: undefined });
      // The wait was planned with nothing in it.
      record.plan[1].outputToken = { ...record.plan[1].outputToken, amount: 0n };
      delete record.results.wait.transactionHash;
    });
    expect(entryOf(old).result.amount).toBe(100_000_000n);
  });

  test("the console hears of each record once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const state = { ...savedRun({ id: "said-once" }), updatedAt: Number.NaN };
    for (let i = 0; i < 3; i++) toHistoryEntry(structuredClone(state), ctx());
    toHistoryEntry({ ...state, id: "another" }, ctx());
    expect(warn.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining("said-once"),
      expect.stringContaining("another"),
    ]);
    warn.mockRestore();
  });
});

describe("a run that waits in a Safe", () => {
  const withWait = (wait: SafeWait, state = waitingRun()) =>
    toHistoryEntry(state, { ...ctx(), waits: new Map([[state.id, wait]]) });

  test.each<[SafeWait, HistoryStatus, string]>([
    [{ kind: "checking" }, "waiting-signatures", "checking who has signed"],
    [{ kind: "waiting", missing: 1, owners: [] }, "waiting-signatures", "waiting for 1 more signature"],
    [{ kind: "not-owner" }, "waiting-signatures", "you can no longer sign for this Safe"],
    [{ kind: "unreachable", signed: [] }, "waiting-signatures", "we can't check the signatures right now"],
    [{ kind: "ready" }, "ready-to-continue", "enough owners have signed"],
    [{ kind: "executed" }, "ready-to-continue", "this request was executed in the Safe"],
    [{ kind: "ready", isRefused: true }, "paused", "the Safe didn't accept a signature"],
    [{ kind: "blocked", by: "earlier" }, "paused", "waiting for an earlier transaction"],
    [{ kind: "replaced" }, "paused", "this request was replaced in the Safe"],
    [{ kind: "unsure" }, "paused", "we can't tell what happened to this request"],
  ])("%o: %s", (wait, status, line) => {
    expect(withWait(wait)).toMatchObject({
      status,
      isUnfinished: true,
      needsAttention: false,
      wait,
      statusLine: `Swap of USDT on Base: ${line}.`,
    });
  });

  test("the labels", () => {
    expect(STATUS_LABELS["waiting-signatures"]).toBe("Waiting for signatures");
    expect(STATUS_LABELS["ready-to-continue"]).toBe("Ready to continue");
  });

  test("until there is an answer it waits for signatures", () => {
    expect(toHistoryEntry(waitingRun(), ctx())).toMatchObject({ status: "waiting-signatures" });
  });

  test("nothing in the Safe to wait for: paused, as before", () => {
    const refused = waitingRun({ status: "superseded" }, ERROR_CODES.SAFE_SERVICE_ERROR);
    expect(toHistoryEntry(refused, { ...ctx(), waits: new Map() })).toMatchObject({ status: "paused", wait: null });
    const own = waitingRun(neverPosted(), ERROR_CODES.USER_REJECTED);
    expect(toHistoryEntry(own, ctx())).toMatchObject({ status: "paused", wait: null });
  });

  test("while it runs, it runs", () => {
    const state = waitingRun({}, undefined, { status: "executing" });
    expect(toHistoryEntry(state, ctx({ running: true }))).toMatchObject({ status: "running", wait: null });
  });

  test("a payment", () => {
    const state = safePayment();
    expect(withWait({ kind: "ready" }, state)).toMatchObject({
      status: "ready-to-continue",
      statusLine: "Payment on Base: enough owners have signed.",
    });
  });

  test("money that stayed is in your Safe, not in your wallet", () => {
    const state = safeRun({ status: "partial" });
    const plan = state.plan.map((step) => ({ ...step, status: "skipped" as const }));
    const [first] = state.sourceTokens;
    expect(toHistoryEntry({ ...state, plan, sourceTokens: [first] }, ctx())?.statusLine).toBe(
      "900 USDT wasn't moved. It stayed in your Safe on Base.",
    );
    expect(toHistoryEntry({ ...state, plan }, ctx())?.statusLine).toMatch(/They stayed in your Safe\.$/);
    const short = safePayment(null, ERROR_CODES.PAYMENT_SHORTFALL);
    const [pay] = short.plan;
    const inputTokens = [{ ...pay.inputTokens[0], amount: 3_000_000_000n }] as TransactionStep["inputTokens"];
    const line = toHistoryEntry({ ...short, plan: [{ ...pay, inputTokens }] }, ctx())?.statusLine;
    expect(line).toContain("your 3,000 USDC is in your Safe on Base.");
  });
});
