import type { Account, Address, Chain, Hex, HttpTransport, Log, WalletClient } from "viem";
import {
  type Call,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { entryPoint06Address, entryPoint07Address, entryPoint08Address } from "viem/account-abstraction";
import { waitForTransactionReceipt } from "viem/actions";
import { gnosis, mainnet } from "viem/chains";
import { tokenMessenger } from "~/data/cctp-contracts";
import { FOREIGN_OMNIBRIDGE, HOME_OMNIBRIDGE, USDC_ON_XDAI, USDC_TRANSMUTER } from "~/data/omnibridge-contracts";
import { BPS_DENOMINATOR, RAILGUN_PROXY, RAILGUN_SHIELD_FEE_BPS } from "~/data/railgun";
import { SETTLER_NATIVE } from "~/data/settler";
import { chains, transports } from "~/data/supported-chains";
import { SWAP_VENUES } from "~/data/swap-venues";
import { USDC } from "~/data/token-contracts";
import { type AccountsMap, accountFor, isSmartAccount, toAccountsMap } from "./accounts";
import { executeCCTPBurn, executeCCTPMint, executeSettlerBurn, getBridgeFee, retrieveAttestations } from "./cctp";
import { canReadRecords, getSnapshot } from "./consolidation-store";
import {
  buildDeloraCalls,
  deriveSwapOutputAmount,
  executeDeloraSwap,
  getSwapQuote,
  simulateSwapDelivery,
  sumTransfersToWallet,
} from "./delora";
import {
  alsoSentFor,
  closeStepSends,
  goOnIncomplete,
  hasOtherOwners,
  importOldSends,
  pruneOldSends,
  spends,
} from "./earlier-sends";
import {
  createTransactionError,
  isQuestion,
  NonceIgnoredError,
  PaymentUncertainError,
  RunNotSavedError,
  SendUncertainError,
} from "./errors";
import { assertBlockFinal, NotFinalError, whenFinal } from "./finality";
import { getNativeBalance } from "./gas";
import { assertFunded, assertLegacyFunded, GasFundingRequired, refreshFunding } from "./gas-affordability";
import {
  estimateChainGasCosts,
  fetchMaxFeePerGas,
  InsufficientNativeForGasError,
  type OperationType,
  routeStepOperations,
} from "./gas-estimation";
import { type GasRefuelRecord, getGasRefuelQuote, waitForRefuelDelivery } from "./gas-refuel";
import { bridgeAmounts, carried, eligibleOf, feeTransfer, fromProducer, totalOf } from "./move-fees";
import {
  executeOmnibridgeBurn,
  executeOmnibridgeClaim,
  executeOmnibridgeDeposit,
  retrieveOmnibridgeClaims,
  waitForOmnibridgeDelivery,
} from "./omnibridge";
import {
  acceptSends,
  allSends,
  blocksOf,
  forgetSends,
  type GoOnAnyway,
  isAllStored,
  isIncomplete,
  isPosted,
  noteBlock,
  noteHeard,
  type OpenSend,
  openOf,
  openSends,
  retireSends,
  startList,
  updateSends,
  usesOwnNonces,
  wasAskedSince,
} from "./open-sends";
import { callKeys, indexAfterPaid } from "./paid-calls";
import {
  gatheredAmount,
  PaymentShortfallError,
  paymentStep,
  QUOTE_DRIFT_TOLERANCE_BPS,
  transferAmount,
} from "./payment";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import { buildRouteCalls, getOwnQuote, simulateRouteDelivery } from "./routing";
import { netRouteOutput } from "./routing/route-fee";
import { getLiveSettler, invalidateLiveSettler } from "./routing/settler-guard";
import { WAIT_STEPS } from "./run-record";
import { hasRequest, logsOfRequest, safeExecutionsIn, versionsOf } from "./safe";
import {
  isSafeWallet,
  prepareStepSendCalls,
  resumeProposal,
  type SafeStepHooks,
  type StepSendHooks,
} from "./safe-send-calls";
import {
  estimateAndSendTransaction,
  type RetryHints,
  SendCallsError,
  type SendCallsFn,
  waitAndCheck,
} from "./send-calls";
import { areWaiting, safeExecutionHooks, settleSend } from "./send-fate";
import { assertWhole, type SendGate, type StepGateOptions, stepGate } from "./send-gate";
import {
  confirmedCalls,
  confirmedPayment,
  paidAtNonce,
  paidDeposits,
  resolveAttempt,
  unusedNonceHints,
  withoutUnknown,
} from "./settle-attempt";
import { settleSubmitted } from "./settle-submitted";
import { type SmartStepHooks, waitForBundle } from "./smart-send-calls";
import {
  attemptSender,
  bundleKey,
  depositOrder,
  maySendPartly,
  nextSender,
  noteReverted,
  sendsOnePerItem,
  shownInLogs,
} from "./step-sends";
import { getTokenBalance } from "./tokens";
import type {
  ConsolidationState,
  EarlierTry,
  RouteStepData,
  SafeProposalRecord,
  SendAttempt,
  SendCallsBundleRecord,
  StepResult,
  TokenAmount,
  TransactionError,
  TransactionStep,
} from "./types";

export { type AttemptOutcome, resolveAttempt } from "./settle-attempt";
export { type SubmittedOutcome, settleSubmitted } from "./settle-submitted";

/**
 * Thrown when a step's preflight balance check finds the wallet doesn't hold
 * enough of one of the input tokens. Surfaced before any signing prompt so
 * the user knows exactly which token / wallet is short rather than seeing a
 * cryptic on-chain revert.
 */
/** Quotes younger than this are reused; older ones get a fresh Delora round-trip. */
const SWAP_QUOTE_STALE_MS = 10_000;

/**
 * Thrown (into the step's error, pausing the plan) when the fresh pre-swap
 * quote under-delivers the plan's expected output by more than the slippage
 * tolerance. The plan is updated with the fresh amounts BEFORE pausing, so the
 * user reviews reality and an explicit retry proceeds on the new baseline.
 *
 * The message deliberately contains "slippage" so `createTransactionError`
 * classifies it as SLIPPAGE_EXCEEDED ("Price changed too much / Retry for new
 * quote") — and deliberately NOT the `ExternalAPIError:` prefix, which would
 * trigger the plan-error auto-retry loop; drift needs explicit user consent.
 */
export class QuoteDriftError extends Error {
  override name = "QuoteDriftError" as const;
  stepId: string;
  plannedAmount: bigint;
  freshAmount: bigint;
  driftBps: number;
  toleranceBps: number;
  /**
   * Set when the step can't run as planned for a reason other than price:
   * `settler-changed` means the 0x registry no longer points at the route
   * step's pinned Settler (or can't be read), so the plan must be made again;
   * `no-route` means a route step's leg no longer has a route (the plan keeps
   * its numbers, and `freshAmount` is 0).
   */
  reason?: "settler-changed" | "no-route";
  constructor(
    step: TransactionStep,
    plannedAmount: bigint,
    freshAmount: bigint,
    reason?: "settler-changed" | "no-route",
  ) {
    const { decimals, symbol } = step.outputToken;
    const driftBps = plannedAmount > 0n ? Number(((plannedAmount - freshAmount) * 10_000n) / plannedAmount) : 0;
    super(
      reason === "settler-changed"
        ? "ExecutionError: The 0x Settler contract this route was planned for is no longer the registered one " +
            "(or the registry can't be read right now). Nothing was sent. Plan again to route through the current contract."
        : reason === "no-route"
          ? "ExecutionError: A fresh search found no route for part of this swap right now. Nothing was sent. " +
            "Retry to search again, or plan again."
          : `Swap quote moved beyond the slippage tolerance: the plan expected at least ` +
            `${formatUnits(plannedAmount, decimals)} ${symbol}, but a fresh quote returns ` +
            `${formatUnits(freshAmount, decimals)} ${symbol} (${(driftBps / 100).toFixed(2)}% less). ` +
            `The plan has been updated with current quotes — review it and retry to continue.`,
    );
    if (reason) this.reason = reason;
    this.stepId = step.id;
    this.plannedAmount = plannedAmount;
    this.freshAmount = freshAmount;
    this.driftBps = driftBps;
    this.toleranceBps = Number(QUOTE_DRIFT_TOLERANCE_BPS);
  }
}

export class InsufficientInputBalanceError extends Error {
  override name = "InsufficientInputBalanceError" as const;
  chainId: number;
  walletAddress: Address;
  token: Address;
  required: bigint;
  actual: bigint;
  constructor(chainId: number, walletAddress: Address, token: Address, required: bigint, actual: bigint) {
    super(
      `Insufficient balance for ${token} on chain ${chainId} for wallet ${walletAddress}: required ${required}, have ${actual}.`,
    );
    this.chainId = chainId;
    this.walletAddress = walletAddress;
    this.token = token;
    this.required = required;
    this.actual = actual;
  }
}

/**
 * Aggregates required amounts per `(chainId, wallet, token)` and verifies the
 * wallet holds at least that much. Throws {@link InsufficientInputBalanceError}
 * on shortfall.
 *
 * If a balance read fails (post-retry RPC error, etc.), the error propagates so
 * the executor pauses instead of broadcasting calldata that will revert on
 * chain — burning gas is worse than asking the user to retry the preflight.
 *
 * Skipped entirely for `claim` and `attestation` steps (no wallet-held inputs).
 * For native (zero-address) inputs, callers should run `adjustNativeTokenForGas`
 * first; this validator checks the post-adjustment amount directly against the
 * wallet balance.
 */
/**
 * A progress update for an in-flight waiting step (gas-refuel delivery, or
 * CCTP attestation). Delivered out-of-band via {@link ExecuteOptions.onStepProgress}
 * because the wait happens inside an awaited `executeStep` — the generator cannot
 * `yield` mid-step. Display-only; never mutates persisted {@link ConsolidationState}.
 */
export type StepProgressEvent =
  | { kind: "refuel"; stepId: string; txHash: string; fromChainId: number; toChainId: number; delivered: boolean }
  | { kind: "attestation"; stepId: string; received: number; total: number }
  // Omnibridge wait: "exit" = AMB signature collection (Gnosis -> mainnet),
  // "enter" = USDC.e delivery watch on Gnosis (mainnet -> Gnosis).
  | { kind: "omnibridge"; stepId: string; direction: "exit" | "enter"; ready: number; total: number }
  // Safe submission lifecycle. `stepIds` lists every member of the batch
  // group so the UI can fan the status out to all rows executing together.
  | {
      kind: "safe";
      stepId: string;
      stepIds: string[];
      phase: "signing" | "proposed" | "executing";
      confirmed: number;
      threshold: number;
      safeTxHash?: string;
      chainId: number;
    }
  // Nothing is sent until the network can't undo an earlier transaction any more. Also before the step is executing.
  | { kind: "settling"; stepId: string; chainId: number }
  // ERC-4337 smart-wallet submission (EIP-5792 bundle) lifecycle.
  | {
      kind: "smart";
      stepId: string;
      stepIds: string[];
      phase: "sending" | "confirming";
      chainId: number;
      bundleId?: string;
      call?: { index: number; total: number };
    };

export interface ExecuteOptions {
  onStepProgress?: (event: StepProgressEvent) => void;
  /**
   * Called with a cloned state whenever a step persists mid-step progress
   * that must survive a tab close (e.g. a freshly-POSTed Safe proposal —
   * losing it would orphan a pending co-signer flow — or a transaction the
   * wallet is about to send). The regular per-yield persistence only fires
   * between steps. It must be stored before this returns, or return false when
   * that failed: what was about to be sent is then taken back (with another
   * call) and the plan pauses with RUN_NOT_SAVED. Any other value counts as stored.
   */
  onInterimState?: (state: ConsolidationState) => unknown;
  /**
   * The hash of the Safe request that the person saw was over, and wants a new one for. Once the chain proves that this
   * one did nothing and never can, a new one is made. Without it the run stops there.
   */
  askAgain?: Hex;
  /** The person saw a question about earlier sends (see send-gate.ts), and this is the answer. It counts for those only. */
  goOnAnyway?: GoOnAnyway;
}

export async function validateInputBalances(step: TransactionStep, state: ConsolidationState): Promise<void> {
  if (step.exactAmount !== undefined) return validatePaymentBalance(step, step.exactAmount, state);
  // Wait/claim steps consume in-flight bridge outputs, not wallet-held funds.
  if (
    step.type === "claim" ||
    step.type === "attestation" ||
    step.type === "gnosis-wait" ||
    step.type === "gnosis-claim"
  )
    return;

  const required = new Map<string, { chainId: number; wallet: Address; token: Address; amount: bigint }>();
  for (const input of step.inputTokens) {
    const tokenAddr = getAddress(input.token);
    const walletAddr = getAddress(input.walletAddress);
    const key = `${input.chainId}:${walletAddr}:${tokenAddr}`;
    const existing = required.get(key);
    if (existing) {
      existing.amount += input.amount;
    } else {
      required.set(key, { chainId: input.chainId, wallet: walletAddr, token: tokenAddr, amount: input.amount });
    }
  }

  for (const { chainId, wallet, token, amount } of required.values()) {
    if (amount === 0n) continue;
    const balance = await getTokenBalance(chainId, wallet, token);
    if (balance < amount) {
      throw new InsufficientInputBalanceError(chainId, wallet, token, amount, balance);
    }
  }
}

/**
 * The payment needs its amount in the wallet, and for a native coin the fee on top, at today's price. Not the sum of
 * its inputs: those can be more than it sends, and the wallet's own earlier steps may have spent some on gas.
 * When it is sent again, the money may be missing because the first try went out: that is no shortfall.
 */
async function validatePaymentBalance(step: TransactionStep, amount: bigint, state: ConsolidationState): Promise<void> {
  const { chainId, outputToken } = step;
  const wallet = step.inputTokens[0].walletAddress;
  // A Safe's owner pays the fee of its transaction.
  const fee =
    isAddressEqual(outputToken.token, zeroAddress) && step.execution?.via !== "safe" ? await paymentFee(step) : 0n;
  const balance = await getTokenBalance(chainId, wallet, outputToken.token);
  if (balance >= amount + fee) return;
  if (step.retryHints || (state.payment?.earlierTries?.length ?? 0) > 0) {
    throw new PaymentUncertainError(`Payment ${step.id} is sent again, and the money for it is gone`);
  }
  throw new PaymentShortfallError(amount + fee - balance, outputToken);
}

/** The fee for sending the payment now: its measured gas at the current price. */
async function paymentFee(step: TransactionStep): Promise<bigint> {
  const maxFeePerGas = await fetchMaxFeePerGas(step.chainId);
  if (step.estimatedGas) return step.estimatedGas.gasUnits * maxFeePerGas;
  return (await estimateChainGasCosts(step.chainId, ["transfer-native"], maxFeePerGas)).totalGasCost;
}

/**
 * What the payment still lacks of what this run gathered for it, as an error, or undefined when it's covered. A
 * native coin needs the planned fee on top, as planning required. Money in the wallet that the plan didn't bring
 * never counts.
 */
function paymentShortfall(step: TransactionStep, state: ConsolidationState): PaymentShortfallError | undefined {
  if (step.exactAmount === undefined) return undefined;
  const native = isAddressEqual(step.outputToken.token, zeroAddress) && step.execution?.via !== "safe";
  const need = step.exactAmount + (native ? (step.estimatedGas?.gasCostWei ?? 0n) : 0n);
  const have = gatheredAmount(step, state.results, state.plan);
  return have < need ? new PaymentShortfallError(need - have, step.outputToken) : undefined;
}

/** For the payment, an uncertain send is a payment that may have gone out. */
function forPayment(step: TransactionStep, error: unknown): unknown {
  if (step.exactAmount === undefined || !(error instanceof SendUncertainError)) return error;
  if (error instanceof PaymentUncertainError) return error;
  const { isWaiting, isRepeated, sends } = error;
  return Object.assign(new PaymentUncertainError(error.message), { isWaiting, isRepeated, sends });
}

/** Notes on the run that the payment went out, once its step succeeded. */
function notePaid(state: ConsolidationState): void {
  const step = paymentStep(state);
  if (!state.payment || !step || state.results[step.id]?.status !== "success") return;
  if (state.payment.outcome !== "paid") state.payment = { ...state.payment, outcome: "paid" };
}

function isLocalFunding(step: TransactionStep) {
  return step.gasFunding !== undefined && step.gasTopUpDestinations?.[0]?.chainId === step.chainId;
}

/**
 * Execute consolidation plan with dependency tracking and error handling (T014)
 * Yields state after each significant change for progress tracking and persistence.
 * @param state - Consolidation state
 * @param walletClient - Wallet client for transaction execution
 * @param opts - Optional out-of-band hooks (e.g. {@link ExecuteOptions.onStepProgress})
 * @yields Updated consolidation state after each step change
 */
export async function* executeConsolidationPlan(
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
): AsyncGenerator<ConsolidationState, void, void> {
  // Validate initial state - allow ready, paused, or executing (for recovery scenarios)
  if (state.status !== "ready" && state.status !== "paused" && state.status !== "executing") {
    throw new Error("Invalid state: must be 'ready', 'paused', or 'executing'");
  }

  // Create a working copy of the state to avoid mutating the parameter
  const workingState: ConsolidationState = {
    ...state,
    status: "executing",
    updatedAt: Date.now(),
    results: { ...state.results },
    plan: [...state.plan],
    metadata: state.metadata ? { ...state.metadata } : undefined,
  };

  // The answer is about the step that stopped there. One from before counts for nothing any more.
  const { goOnAnyway } = opts ?? {};
  const answered = goOnAnyway?.sendAgain ? state.plan[state.currentStepIndex] : undefined;
  const isAnswered = ({ id, execution }: TransactionStep) =>
    id === answered?.id || (execution !== undefined && execution.batchId === answered?.execution?.batchId);
  workingState.plan = workingState.plan.map(({ sendAgain: _, sendAgainAt: __, ...step }) =>
    isAnswered(step) ? { ...step, sendAgain: goOnAnyway?.sendAgain, sendAgainAt: Date.now() } : step,
  );

  // Yield initial state change
  yield structuredClone(workingState);

  if (goOnAnyway?.forget) forgetSends(goOnAnyway.sends);
  else if (goOnAnyway?.landed) noteHeard(state.id, goOnAnyway.landed, true);
  else if (goOnAnyway) {
    acceptSends(goOnAnyway.sends, state.id, state.plan[state.currentStepIndex]?.id, goOnAnyway.isReplacing);
  }
  if (goOnAnyway?.isIncomplete) goOnIncomplete();
  if (goOnAnyway?.paidBefore) noteHeard(state.id, goOnAnyway.paidBefore, true);
  pruneOldSends();

  // Execute steps in order
  for (let i = workingState.currentStepIndex; i < workingState.plan.length; i++) {
    let step = workingState.plan[i];
    const updatedState = {
      ...workingState,
      currentStepIndex: i,
    };
    Object.assign(workingState, updatedState);

    // Skip if already completed or failed
    const existingResult = workingState.results[step.id];
    if (existingResult?.status === "success" || existingResult?.status === "failed") {
      continue;
    }

    // Check if step should be skipped (T015)
    if (shouldSkipStep(step, workingState.results)) {
      const skipReason = getSkipReason(step, workingState.results);
      const skippedStep = { ...step, status: "skipped" as const };
      workingState.results = {
        ...workingState.results,
        [step.id]: {
          stepId: step.id,
          status: "skipped",
          chainId: step.chainId,
          skipReason,
        },
      };
      workingState.plan = [...workingState.plan];
      workingState.plan[i] = skippedStep;
      workingState.updatedAt = Date.now();

      // Yield state after skipping step
      yield structuredClone(workingState);
      continue;
    }

    // Partial-dependency pruning: drop inputs produced by failed/skipped steps
    // so a step that still has usable inputs (independently-held funds or
    // successfully-produced outputs) runs on only what remains, rather than
    // over-counting a balance that no longer exists. `shouldSkipStep` above has
    // already guaranteed at least one usable input survives.
    const prunedStep = pruneUnusableInputs(workingState.plan[i], workingState.results);
    if (prunedStep !== workingState.plan[i]) {
      workingState.plan = [...workingState.plan];
      workingState.plan[i] = prunedStep;
      workingState.updatedAt = Date.now();
    }

    const track = () => {
      if (!maySendPartly(step) || step.tracked) return;
      step = { ...step, tracked: true };
      workingState.plan = workingState.plan.map((planStep) =>
        planStep.id === step.id ? { ...planStep, tracked: true } : planStep,
      );
    };
    // Never tried, by no version: also when a question stops it before it is looked up.
    if (step.status === "pending" && !step.attempt && !("error" in step)) {
      track();
      if (spends(step) && !step.isListed) {
        startList();
        step = { ...step, isListed: true };
        const { id } = step;
        workingState.plan = workingState.plan.map((one) => (one.id === id ? { ...one, isListed: true } : one));
      }
    }

    // Never send twice: a step that may already have gone out is settled first,
    // before quotes and balance checks, which fail once its input is spent.
    const sender = attemptSender(step, workingState, walletClient.account.address);
    const members = getBatchGroupMembers(workingState, workingState.plan[i]);
    const { id: stepId } = step;
    const onWait = (chainId: number) => opts?.onStepProgress?.({ kind: "settling", stepId, chainId });
    let earlier: EarlierSend;
    try {
      assertWhole(step);
      earlier = await whenFinal(
        () => settleEarlierSend(members, sender, workingState, walletClient, opts?.askAgain),
        onWait,
      );
    } catch (error) {
      earlier = { kind: "failed", error };
    }
    if (earlier.kind === "settled" && isLocalFunding(step)) {
      try {
        await assertFunded(step);
      } catch (error) {
        earlier = { kind: "failed", error };
      }
    }
    if (earlier.kind === "failed") {
      await describeUnsure(earlier.error, members, workingState);
      pauseOnEarlierSend(workingState, i, members, earlier.error);
      yield structuredClone(workingState);
      return;
    }
    if (earlier.kind === "settled") {
      await applyStepResults(workingState, earlier.results, opts);
      yield structuredClone(workingState);
      continue;
    }
    const submitted = earlier.submitted === true;
    if (earlier.beside) {
      const { sent, attempt, retryHints } = earlier.beside;
      const own = { ...setAside(step, sent, workingState), attempt, retryHints };
      step = { ...step, ...own };
      workingState.plan = workingState.plan.map((planStep) =>
        members.some((member) => member.id === planStep.id) ? { ...planStep, ...own } : planStep,
      );
    }
    if (earlier.isOver) {
      // What was sent before can't do anything any more, so the next try starts without it.
      const clean = { attempt: undefined, transactionHash: undefined };
      step = { ...step, ...clean };
      workingState.plan = workingState.plan.map((planStep) =>
        members.some((member) => member.id === planStep.id) ? { ...planStep, ...clean } : planStep,
      );
    }

    // The payment goes out only when what this run gathered for it covers it, and then exactly its amount.
    // `step` is the one from before pruning: what failed counts for nothing either way.
    const shortfall = submitted ? undefined : paymentShortfall(step, workingState);
    if (shortfall) {
      pauseOnEarlierSend(workingState, i, [workingState.plan[i]], shortfall);
      yield structuredClone(workingState);
      return;
    }

    track();
    if (earlier.retryHints !== step.retryHints) {
      const { retryHints } = earlier;
      step = { ...step, retryHints };
      workingState.plan = workingState.plan.map((planStep) =>
        members.some((member) => member.id === planStep.id) ? { ...planStep, retryHints } : planStep,
      );
    }

    // Refresh swap quote immediately before execution so the UI shows the
    // freshest amount (and any delta vs the previously displayed quote).
    // Skip when the quote was fetched within `SWAP_QUOTE_STALE_MS` to avoid
    // an extra Delora round-trip on rapid retry/skip cycles — quotes don't
    // meaningfully drift on that timescale, and each skip saves a unit of
    // Delora's per-IP rate-limit quota.
    //
    // Drift policy (time passes between planning and execution, and between
    // steps): a fresh quote within the slippage tolerance is adopted and
    // execution continues; a fresh quote below `planned × (1 − tolerance)` is
    // ALSO adopted (the paused plan must show reality, and the on-chain
    // minOutputAmount floor would otherwise protect only the degraded quote)
    // but the step fails with QuoteDriftError and the plan pauses for an
    // explicit user retry on the new baseline.
    //
    // Route steps follow the same policy on their own re-searched routes; they
    // refresh from the pruned plan entry, and adopt fresh routes even when the
    // output is unchanged so executeStep doesn't search again.
    //
    // What is already submitted has its price fixed, so it isn't quoted again:
    // that includes a Safe's request that waits for signatures or for its turn.
    if (
      !submitted &&
      (step.type === "swap" || step.type === "route") &&
      (step.quotedAt === undefined || Date.now() - step.quotedAt >= SWAP_QUOTE_STALE_MS)
    ) {
      const current = step.type === "route" ? workingState.plan[i] : step;
      const refreshedStep = await refreshSwapQuote(current);
      if (refreshedStep.outputToken.amount === step.outputToken.amount && refreshedStep.type === "route") {
        workingState.plan = [...workingState.plan];
        workingState.plan[i] = refreshedStep;
      } else if (refreshedStep.outputToken.amount !== step.outputToken.amount) {
        // Route steps compare against the planned output scaled to their
        // current (possibly pruned) inputs, so smaller inputs aren't drift.
        const plannedAmount =
          current.type === "route" && current.route
            ? await routeDriftBaseline(current, current.route).catch(() => step.outputToken.amount)
            : step.outputToken.amount;
        const freshAmount = refreshedStep.outputToken.amount;

        // Quote changed - update plan and recalculate downstream steps
        workingState.plan = [...workingState.plan];
        workingState.plan[i] = refreshedStep;

        // Recalculate downstream steps with new quote estimate
        const { plan } = await recalculatePlan(workingState, i, refreshedStep.outputToken);
        workingState.plan = plan;
        workingState.updatedAt = Date.now();

        if (freshAmount < driftFloor(plannedAmount)) {
          const txError = createTransactionError(new QuoteDriftError(refreshedStep, plannedAmount, freshAmount));
          const failedStep = { ...workingState.plan[i], status: "failed" as const, error: txError };
          workingState.plan = [...workingState.plan];
          workingState.plan[i] = failedStep;
          workingState.results = {
            ...workingState.results,
            [failedStep.id]: {
              stepId: failedStep.id,
              status: "failed",
              chainId: failedStep.chainId,
              error: txError,
            },
          };
          workingState.status = "paused";
          workingState.currentStepIndex = i;
          workingState.updatedAt = Date.now();
          yield structuredClone(workingState);
          return;
        }

        // Yield state after quote refresh so UI updates with new estimates
        yield structuredClone(workingState);
      }
    }

    // Execute step - create new step reference with executing status
    const executingStep = { ...workingState.plan[i], status: "executing" as const };
    workingState.plan = [...workingState.plan];
    workingState.plan[i] = executingStep;
    workingState.updatedAt = Date.now();

    // Yield state when starting step execution
    yield structuredClone(workingState);

    // Atomic batch groups (independent same-chain steps of one Safe or one
    // ERC-4337 smart wallet) execute as ONE on-chain submission when the
    // first member is reached; the remaining members are resolved from the
    // shared result and skipped by the "already completed" check on their own
    // iterations. They succeed, fail, and retry together (the batch is
    // atomic). Reconciliation of a prior attempt happens through the
    // persisted proposal/bundle record inside the account's send path, not
    // the per-step tx-hash probe.
    const groupMembers = getBatchGroupMembers(workingState, executingStep);
    if (groupMembers.length > 1) {
      // Mark every member as executing so the whole group shows live status.
      workingState.plan = workingState.plan.map((planStep) =>
        groupMembers.some((member) => member.id === planStep.id)
          ? { ...planStep, status: "executing" as const }
          : planStep,
      );
      workingState.updatedAt = Date.now();
      yield structuredClone(workingState);

      try {
        const batch = getBatchGroupMembers(workingState, executingStep);
        const groupResults =
          (submitted && (await finishSubmitted(batch, workingState, walletClient, opts))) ||
          (await executeAtomicBatchGroup(batch, workingState, walletClient, opts, submitted));

        await applyStepResults(workingState, groupResults, opts);
        yield structuredClone(workingState);
        continue;
      } catch (error) {
        // Atomic failure: every member of the group fails with the same
        // error/hash/hints, and the plan pauses at the first member.
        await describeUnsure(error, groupMembers, workingState);
        const txError = errorOf(error, groupMembers[0]);
        const recoveredHash = error instanceof SendCallsError ? error.transactionHash : undefined;
        const retryHints =
          error instanceof SendCallsError && error.nonce !== undefined && error.maxFeePerGas !== undefined
            ? {
                nonce: error.nonce,
                maxFeePerGas: error.maxFeePerGas,
                maxPriorityFeePerGas: error.maxPriorityFeePerGas,
              }
            : undefined;
        workingState.plan = [...workingState.plan];
        for (const member of groupMembers) {
          const memberIndex = workingState.plan.findIndex((planStep) => planStep.id === member.id);
          if (memberIndex >= 0) {
            workingState.plan[memberIndex] = {
              ...workingState.plan[memberIndex],
              status: "failed",
              error: txError,
              transactionHash: recoveredHash ?? workingState.plan[memberIndex].transactionHash,
              retryHints: retryHints ?? workingState.plan[memberIndex].retryHints,
              attempt: attemptAfter(error, workingState.plan[memberIndex], toAccountsMap(workingState.accounts)),
            };
          }
          workingState.results = {
            ...workingState.results,
            [member.id]: {
              stepId: member.id,
              status: "failed",
              chainId: member.chainId,
              error: txError,
              transactionHash: recoveredHash,
            },
          };
        }
        workingState.status = "paused";
        workingState.currentStepIndex = i;
        workingState.updatedAt = Date.now();
        yield structuredClone(workingState);
        return;
      }
    }

    // Only for a hash without a saved attempt, proposal or bundle. The rest was
    // looked up above, and for a Safe or smart wallet this check would be
    // wrong: their outer transaction can succeed while the calls inside fail.
    //
    // Verify-before-retry: if a prior attempt left a tx hash on this step
    // (e.g. log parsing threw after a successful on-chain swap, or
    // waitForReceipt failed after broadcast), check the chain before
    // re-broadcasting. The outcome decides whether to short-circuit with a
    // reconciled success, fall through with same-nonce replay (retryHints
    // intact), fall through with fresh nonce (chain-confirmed revert), or
    // pause for user intervention (nonce consumed by an unrelated tx).
    if (executingStep.transactionHash && !executingStep.attempt && !earlier.viaAccount) {
      let outcome = await tryReconcileFromChain(executingStep, workingState);
      if (outcome?.kind === "reverted") {
        try {
          let seen: ReconcileOutcome | null = outcome;
          outcome = await whenFinal(async () => {
            // After a wait it is read again: a block that was undone can have come back with another result.
            const now = seen ?? (await tryReconcileFromChain(executingStep, workingState));
            seen = null;
            if (now?.kind === "reverted" && now.blockNumber !== undefined) {
              await assertBlockFinal(executingStep.chainId, now.blockNumber);
            }
            return now;
          }, onWait);
        } catch (error) {
          await describeUnsure(error, [executingStep], workingState);
          pauseOnEarlierSend(workingState, i, [executingStep], error);
          yield structuredClone(workingState);
          return;
        }
      }
      // A payment is never sent again next to one that may have gone out: only a pending one is waited for.
      if (
        executingStep.exactAmount !== undefined &&
        outcome &&
        outcome.kind !== "success" &&
        outcome.kind !== "reverted"
      ) {
        const waited = await waitForPendingPayment(executingStep);
        outcome = waited ? await tryReconcileFromChain(executingStep, workingState) : outcome;
        if (outcome?.kind !== "success" && outcome?.kind !== "reverted") {
          const cause = new PaymentUncertainError(`Can't tell whether payment ${executingStep.id} was sent`);
          await describeUnsure(cause, [executingStep], workingState);
          pauseOnEarlierSend(workingState, i, [executingStep], cause);
          yield structuredClone(workingState);
          return;
        }
      }
      if (outcome?.kind === "success") {
        if (isLocalFunding(executingStep)) {
          try {
            await assertFunded(executingStep);
          } catch (error) {
            pauseOnEarlierSend(workingState, i, [executingStep], error);
            yield structuredClone(workingState);
            return;
          }
        }
        await applyStepResults(workingState, [outcome.result], opts);
        yield structuredClone(workingState);
        continue;
      }
      if (outcome?.kind === "reverted") {
        // On-chain revert consumed the nonce. Clear retryHints so the next
        // broadcast goes out at a fresh nonce. An approval that an earlier version saved as the swap paid nothing either.
        const { id, transactionHash } = executingStep;
        const isThis = (hash: Hex) => hash === transactionHash;
        retireSends((send) => send.runId === state.id && send.stepIds.includes(id) && send.hashes.some(isThis));
        executingStep.retryHints = undefined;
        executingStep.transactionHash = undefined;
        workingState.plan = [...workingState.plan];
        workingState.plan[i] = executingStep;
      } else if (outcome?.kind === "nonce-consumed-other") {
        // The wallet's nonce advanced past our retryHints.nonce but our hash
        // isn't on chain — a different tx (wallet cancel, manual speedup)
        // consumed our nonce. We can't safely auto-retry; surface to the user.
        const txError = createTransactionError(
          new Error(
            "Original transaction's nonce was consumed by a different transaction (e.g. wallet speed-up, cancellation, or manual replacement). Review on-chain and skip this step if the replacement succeeded.",
          ),
        );
        const failedStep = {
          ...executingStep,
          status: "failed" as const,
          error: txError,
          retryHints: undefined,
        };
        workingState.results = {
          ...workingState.results,
          [failedStep.id]: {
            stepId: failedStep.id,
            status: "failed",
            chainId: failedStep.chainId,
            error: txError,
            transactionHash: executingStep.transactionHash,
          },
        };
        workingState.plan = [...workingState.plan];
        workingState.plan[i] = failedStep;
        workingState.status = "paused";
        workingState.currentStepIndex = i;
        workingState.updatedAt = Date.now();
        yield structuredClone(workingState);
        return;
      }
      const unseen = outcome?.kind === "not-found" || outcome?.kind === "rpc-error";
      // Without an attempt nobody was asked about it yet.
      const isNonceFree = !executingStep.attempt && usesOwnNonces(sender);
      if (outcome?.kind === "unknown" || (unseen && (!executingStep.retryHints || isNonceFree))) {
        // It may have paid already, and for one that isn't found there is no nonce
        // that keeps a new transaction from going out next to it.
        const cause = new SendUncertainError(`Can't find what step ${executingStep.id} already sent`);
        await describeUnsure(cause, [executingStep], workingState);
        pauseOnEarlierSend(workingState, i, [executingStep], cause);
        yield structuredClone(workingState);
        return;
      }
      // "not-found" / "rpc-error" with retryHints, or null: fall through. The same
      // nonce can't be used twice, so a replay can't go out next to the first.
    }

    try {
      const finished = submitted && (await finishSubmitted([executingStep], workingState, walletClient, opts));
      const result = finished
        ? finished[0]
        : await executeStep(executingStep, workingState, walletClient, opts, submitted);

      if (isLocalFunding(executingStep) && result.transactionHash) {
        executingStep.transactionHash = result.transactionHash;
        opts?.onInterimState?.(structuredClone(workingState));
        await assertFunded(executingStep);
      }
      // Success - create new step reference with success status. Clear any
      // retryHints and attempt, so a fresh failure starts the replacement
      // cycle anew.
      takeOver(workingState, [result]);
      const successStep = {
        ...executingStep,
        status: "success" as const,
        transactionHash: result.transactionHash,
        executedAt: Date.now(),
        retryHints: undefined,
        attempt: undefined,
      };
      workingState.results = {
        ...workingState.results,
        [successStep.id]: result,
      };
      workingState.plan = [...workingState.plan];
      workingState.plan[i] = successStep;
      workingState.updatedAt = Date.now();
      notePaid(workingState);

      // Apply any metadata patch the step requested (e.g. attestation step
      // stashes Circle attestations here for the downstream claim step).
      if (result.metadataPatch) {
        workingState.metadata = { ...workingState.metadata, ...result.metadataPatch };
      }

      // Recalculate remaining steps with actual amounts (T016)
      if (result.actualOutput) {
        const { plan } = await recalculatePlan(workingState, i, result.actualOutput);
        workingState.plan = plan;
        workingState.updatedAt = Date.now();
      }

      closeDone(workingState, [result], opts);
      // Yield state after successful step execution
      yield structuredClone(workingState);
    } catch (error) {
      // Failure - create new step reference with failed status. If the failure
      // surfaced after the wallet broadcast a tx (SendCallsError), preserve
      // the hash so the user has a chain link and the retry path can verify
      // on-chain status before re-broadcasting (avoids double-spend when the
      // tx actually succeeded but our parsing / receipt wait failed).
      await describeUnsure(error, [executingStep], workingState);
      const cause = forPayment(executingStep, error);
      const txError = errorOf(cause, executingStep);
      const recoveredHash = error instanceof SendCallsError ? error.transactionHash : undefined;
      // Whenever the wallet captured nonce + fees for this broadcast, preserve
      // them so the next attempt can replay at the same nonce. The retry path
      // probes the chain (`tryReconcileFromChain`) to decide whether to honor
      // the hints (replay) or drop them (chain-confirmed revert → fresh nonce).
      // USER_REJECTED self-excludes because the wallet throws before nonce is
      // captured, so `error.nonce` remains undefined.
      const retryHints =
        error instanceof SendCallsError && error.nonce !== undefined && error.maxFeePerGas !== undefined
          ? {
              nonce: error.nonce,
              maxFeePerGas: error.maxFeePerGas,
              maxPriorityFeePerGas: error.maxPriorityFeePerGas,
            }
          : undefined;
      const failedStep = {
        ...executingStep,
        status: "failed" as const,
        error: txError,
        transactionHash: recoveredHash ?? executingStep.transactionHash,
        retryHints: retryHints ?? executingStep.retryHints,
        attempt: attemptAfter(cause, executingStep, toAccountsMap(workingState.accounts)),
      };
      workingState.results = {
        ...workingState.results,
        [failedStep.id]: {
          stepId: failedStep.id,
          status: "failed",
          chainId: failedStep.chainId,
          error: txError,
          transactionHash: recoveredHash,
        },
      };
      workingState.plan = [...workingState.plan];
      workingState.plan[i] = failedStep;
      workingState.updatedAt = Date.now();

      // Always pause on failure so the user decides per step (retry, or skip
      // exactly this one and resume). Steps whose dependencies were skipped are
      // auto-skipped at the top of the loop on the next run — but we never run
      // the remainder of the plan unattended after a failure.
      workingState.status = "paused";
      workingState.currentStepIndex = i;

      // Yield paused state and return
      yield structuredClone(workingState);
      return;
    }
  }

  // All steps completed without an unhandled failure (failures pause + return
  // above). A plan that reaches here may still contain skipped steps.
  const hasSkipped = Object.values(workingState.results).some((r) => r.status === "skipped");
  const hasFailed = Object.values(workingState.results).some((r) => r.status === "failed");
  const finalStatus = hasSkipped || hasFailed ? ("partial" as const) : ("completed" as const);
  workingState.status = finalStatus;
  workingState.currentStepIndex = workingState.plan.length;
  workingState.updatedAt = Date.now();

  // Yield final state and return
  yield structuredClone(workingState);
}

/**
 * An earlier version noted what it sent only in the step, and that goes once it is done. Its other transactions, such as
 * the first of two swaps, can still be undone.
 */
function takeOver(state: ConsolidationState, results: StepResult[]): void {
  importOldSends(
    [state],
    undefined,
    results.map(({ stepId }) => `${state.id}:${stepId}`),
  );
}

/**
 * What was sent for a step that is done now doesn't have to be remembered any more, once the run is stored like that: a
 * reload would otherwise forget both.
 */
function closeDone(state: ConsolidationState, results: StepResult[], opts: ExecuteOptions | undefined): void {
  const add = ({ stepId }: StepResult, more: Partial<StepResult>) => {
    state.results = { ...state.results, [stepId]: { ...state.results[stepId], ...more } };
  };
  for (const result of results) {
    const minedIn = blocksOf(state.id, result.stepId, result.transactionHash);
    if (minedIn) add(result, { minedIn });
  }
  const isStored = opts?.onInterimState?.(structuredClone(state)) !== false;
  for (const result of results) {
    closeStepSends(state, result, isStored);
    const alsoSent = alsoSentFor(state.id, result);
    if (alsoSent.length > 0) add(result, { alsoSent });
  }
}

/** Records finished steps in the working state, and carries their amounts on to the steps that use them. */
async function applyStepResults(
  state: ConsolidationState,
  results: StepResult[],
  opts?: ExecuteOptions,
): Promise<void> {
  takeOver(state, results);
  state.plan = [...state.plan];
  for (const result of results) {
    const index = state.plan.findIndex((planStep) => planStep.id === result.stepId);
    if (index >= 0) {
      state.plan[index] = {
        ...state.plan[index],
        status: "success",
        transactionHash: result.transactionHash,
        executedAt: Date.now(),
        retryHints: undefined,
        attempt: undefined,
      };
    }
    state.results = { ...state.results, [result.stepId]: result };
    // A reconciled step can carry metadata too (e.g. a reconstructed Omnibridge delivery record).
    if (result.metadataPatch) state.metadata = { ...state.metadata, ...result.metadataPatch };
  }
  for (const result of results) {
    if (!result.actualOutput) continue;
    const index = state.plan.findIndex((planStep) => planStep.id === result.stepId);
    state.plan = (await recalculatePlan(state, index, result.actualOutput)).plan;
  }
  notePaid(state);
  state.updatedAt = Date.now();
  closeDone(state, results, opts);
}

/** What the executor does with a step that may already have been sent. */
type EarlierSend =
  // `submitted`: a proposal or bundle is still waiting, so go on with that one, whatever the balance is now.
  // `viaAccount`: a Safe or smart wallet sends it, and its proposal or bundle was looked up.
  // `isOver`: the chain shows that what was sent for a Safe's earlier request did nothing and never can.
  // `sendsNothing`: all that is left is to wait for what is out, or to collect it. If more turns out to be needed, the
  // gate decides about that.
  | {
      kind: "run";
      retryHints?: RetryHints;
      submitted?: boolean;
      sendsNothing?: boolean;
      viaAccount?: boolean;
      isOver?: boolean;
      /** Nobody can tell what became of these, and the person chose to send it again. `attempt` is what is left without. */
      beside?: { sent: { hash: Hex; nonce?: number; item?: number }[]; attempt?: SendAttempt; retryHints?: RetryHints };
    }
  | { kind: "settled"; results: StepResult[] }
  | { kind: "failed"; error: unknown };

/**
 * Settles what an earlier try may have sent, for a step found as executing (the
 * tab closed) as well as on a retry. `members` are the steps that went out
 * together; they are settled or run again as a whole.
 */
async function settleEarlierSend(
  members: TransactionStep[],
  sender: Address,
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  askAgain?: Hex,
): Promise<EarlierSend> {
  const step = members[0];
  const { attempt, retryHints } = step;
  if (WAIT_STEPS.has(step.type)) return { kind: "run", retryHints };
  const isPayment = step.exactAmount !== undefined;
  const uncertain: EarlierSend = {
    kind: "failed",
    error: isPayment
      ? new PaymentUncertainError(`Can't tell whether payment ${step.id} was already sent`)
      : new SendUncertainError(`Can't tell whether step ${step.id} was already sent`),
  };
  const settled = async (hash: Hex, by = state): Promise<EarlierSend> => {
    const results = await settledResults(members, hash, by);
    return results ? { kind: "settled", results } : uncertain;
  };
  const before = await landedBefore(step, state);
  if (before) return settled(before.hash, before.state);
  const isAgain = step.sendAgain !== undefined && !isPayment;

  const viaSafe = step.execution?.via === "safe";
  if (viaSafe || isSmartAccount(toAccountsMap(state.accounts), sender)) {
    const outcome = await settleSubmitted(step, state, walletClient, askAgain);
    if (outcome.kind === "settled") return settled(outcome.hash);
    if (outcome.kind === "uncertain") return uncertain;
    if (outcome.kind === "beside") {
      const sent = [...(attempt?.earlier ?? []), ...(attempt?.sent ?? [])].map(({ hash }) => hash);
      const hashes = [...sent, ...(step.transactionHash ? [step.transactionHash as Hex] : [])];
      return { kind: "run", beside: { sent: [...new Set(hashes)].map((hash) => ({ hash })) } };
    }
    // The wallet was asked for the payment and no bundle or proposal is known: it may be out, and a Retry isn't an
    // answer to that.
    const isOver = outcome.kind === "none" ? outcome.isProven === true : outcome.isSendOver === true;
    if (isPayment && outcome.kind === "none" && attempt && !isOver) return uncertain;
    // With hints in the outcome, what was sent can still land at any number of the Safe: only this nonce prevents that.
    // Otherwise the Safe's number keeps a proposal from executing twice, and this only replaces an execTransaction that
    // is still pending. For a payment hints mean that an earlier try may still go through, and one that is over can't.
    let hints = outcome.retryHints;
    if (!hints && !(isOver && (isPayment || !attempt))) {
      // A nonce of the wallet that sent before means nothing to another one.
      const isSameSender = !viaSafe || isAddressEqual(sender, nextSender(step, state, sender));
      if (!isSameSender) hints = undefined;
      else hints = viaSafe && attempt ? await unusedNonceHints(step, sender).catch(() => undefined) : retryHints;
    }
    const batchId = step.execution?.batchId ?? step.id;
    const record = viaSafe ? state.metadata?.safe?.proposals?.[batchId] : state.metadata?.smart?.bundles?.[batchId];
    return {
      kind: "run",
      retryHints: hints,
      submitted: outcome.kind === "open",
      sendsNothing: outcome.kind === "open" && !viaSafe,
      viaAccount: record !== undefined || attempt !== undefined,
      isOver,
    };
  }

  const interrupted = step.status === "executing";
  if (!attempt) {
    // An earlier version tried this step (`retryStep` leaves the cleared error behind)
    // and didn't save which of its payments went through.
    if (!interrupted && !step.tracked && "error" in step && maySendPartly(step)) return uncertain;
    if (!interrupted) return { kind: "run", retryHints };
    // A payment's attempt is saved before the wallet is asked, and every version that pays saves one: without an
    // attempt or a hash, the wallet was never asked.
    // The same goes for every step of a version that saves prices.
    if ((isPayment || state.prices !== undefined) && !step.transactionHash) return { kind: "run", retryHints };
    // Saved by a version that didn't record attempts.
    let outcome = await tryReconcileFromChain(step, state);
    if (isPayment && outcome?.kind !== "success" && (await waitForPendingPayment(step))) {
      outcome = await tryReconcileFromChain(step, state);
    }
    return outcome?.kind === "success" ? { kind: "settled", results: [outcome.result] } : uncertain;
  }

  // Read once: two nodes can disagree, and then a payment could count as pending
  // here while the new one goes out at the next nonce.
  const hints = await unusedNonceHints(step, sender).catch(() => null);
  if (isAgain && hints !== null) {
    const left = await withoutUnknown(step, hints);
    const found = left && (await resolveAttempt(step, sender, Promise.resolve(hints), state.id));
    if (found?.kind === "done") return settled(found.hash);
    if (left && found?.kind === "uncertain") {
      const paid = await confirmedCalls({ ...step, attempt: left.attempt }, left.retryHints);
      return { kind: "run", retryHints: left.retryHints, submitted: paid.length > 0, beside: left };
    }
  }
  const deposits = step.type === "gas-topup" ? depositOrder(step).length : 0;
  if (deposits > 1 && (await paidDeposits(step, state, hints ?? undefined)).size === deposits) {
    // Every deposit is confirmed, so the step only has to collect them.
    return { kind: "run", submitted: true, sendsNothing: true };
  }

  let outcome = await resolveAttempt(step, sender, Promise.resolve(hints), state.id);
  if (isPayment && outcome.kind === "uncertain") {
    // The list can have lost what knew it. Then what used its nonce still can tell.
    const paid = await paidAtNonce(step, sender, state);
    if (paid) return settled(paid);
  }
  if (isPayment && (outcome.kind === "replace" || outcome.kind === "uncertain")) {
    // A payment that may have gone out is never sent again by itself, on resume or on Retry: not at the same nonce
    // either, since the person may have sped it up in the wallet. Only one the network has pending is waited for.
    if (!(await waitForPendingPayment(step))) return uncertain;
    outcome = await resolveAttempt(step, sender, undefined, state.id);
    if (outcome.kind === "replace" || outcome.kind === "uncertain") return uncertain;
  }
  switch (outcome.kind) {
    case "done":
      return settled(outcome.hash);
    case "rerun": {
      // Nothing it sent is confirmed, so when it sent only its payment, that one failed.
      // Without a hash, the chain showed what used its nonce.
      const [only, ...others] = attempt.sent;
      if (only?.isFinalCall && !only.cancelled && others.length === 0) noteReverted(attempt, only.hash);
      return { kind: "run" };
    }
    case "replace":
      return { kind: "run", retryHints: outcome.retryHints };
    case "uncertain": {
      if (interrupted || hints === null || (hints === undefined && outcome.unreadable)) return uncertain;
      // The person's answer is about a request that never got a hash. What did get one is looked up.
      const paid = await confirmedPayment(step, hints);
      if (paid) return settled(paid);
      // It only goes on when the person chose that after they were told.
      if (!step.sendAgain && !attempt.isUnasked) return uncertain;
      // Once a call that can pay is confirmed the input may be spent, so its balance says nothing.
      return { kind: "run", retryHints: hints, submitted: (await confirmedCalls(step, hints)).length > 0 };
    }
  }
}

/**
 * Takes what nobody can tell about out of the step, and notes it there for good: it can go through whatever becomes of
 * the new one. A Safe gets a new request. Its old one isn't called over, which would say that nothing was sent.
 */
function setAside(
  step: TransactionStep,
  sent: { hash: Hex; nonce?: number; item?: number }[],
  state: ConsolidationState,
) {
  const { execution, attempt, retryHints, earlierTries = [] } = step;
  const proposals = state.metadata?.safe?.proposals;
  const record = execution?.via === "safe" ? proposals?.[execution.batchId] : undefined;
  if (execution && record) {
    const { outcome: _, ...open } = record;
    const superseded = { ...open, status: "superseded" as const };
    state.metadata = { ...state.metadata, safe: { proposals: { ...proposals, [execution.batchId]: superseded } } };
  }
  // What was on the list and isn't any more did nothing and never can, so there is nothing to remember.
  const isOwn = (send: OpenSend) => send.runId === state.id && send.stepIds.includes(step.id) && !isPosted(send);
  const isOver = attempt?.isListed === true && !allSends().some(isOwn) && !isIncomplete() && isAllStored();
  if (isOver) return { transactionHash: undefined };
  const listed = openOf(state.id, [step.id]).filter((send) => !isPosted(send));
  // Without a hash there is only what the wallet was asked for.
  const asked = { nonce: attempt ? attempt.nonce : retryHints?.nonce, item: attempt?.item };
  const tries: { hash?: Hex; nonce?: number; item?: number }[] = sent.length > 0 ? sent : [asked];
  const isOfLast = (hash?: Hex) => attempt === undefined || attempt.sent.some((entry) => entry.hash === hash);
  const before = tries.map(
    ({ hash, item, nonce = isOfLast(hash) ? asked.nonce : undefined }): EarlierTry => ({
      at: Date.now(),
      hashes: hash ? [hash] : [],
      sameNonce: false,
      ...(nonce === undefined ? {} : { nonce }),
      ...(item === undefined ? {} : { item }),
      // Without room for the list, a run that names it would look as if the list was lost.
      ...(listed.length > 0 && isAllStored() ? { isListed: true as const, sends: listed.map(({ id }) => id) } : {}),
    }),
  );
  return { transactionHash: undefined, earlierTries: [...earlierTries, ...before] };
}

/**
 * What a step sent before it was sent again, when that went through after all: then it is done. Not for a step that
 * a wallet pays in parts, where the gate counts each of them. `state` has the request of the Safe that it executed.
 */
async function landedBefore(
  step: TransactionStep,
  state: ConsolidationState,
): Promise<{ hash: Hex; state: ConsolidationState } | undefined> {
  const { execution } = step;
  if (!step.earlierTries || (!execution && (maySendPartly(step) || sendsOnePerItem(step)))) return undefined;
  const proposals = state.metadata?.safe?.proposals;
  const record = execution?.via === "safe" ? proposals?.[execution.batchId] : undefined;
  for (const send of openOf(state.id, [step.id]).filter((one) => !isPosted(one))) {
    const fate = await settleSend(send).catch((error) => {
      // The gate waits for that where it matters.
      if (error instanceof NotFinalError) return undefined;
      throw error;
    });
    if (fate?.kind !== "landed") continue;
    const { hash } = fate;
    if (!execution || !record || !send.safe) return { hash, state };
    // The transaction can have executed other requests too, and the record is about the new one by now.
    const own = { ...record, safeTxHash: send.safe.safeTxHash, replacedTxHashes: undefined };
    const safe = { proposals: { ...proposals, [execution.batchId]: own } };
    return { hash, state: { ...state, metadata: { ...state.metadata, safe } } };
  }
  return undefined;
}

/**
 * The run with its Safe payment cleared of what was sent for it, when the chain shows now that this paid nothing and
 * never can. Null when that isn't certain. Sends and asks nothing.
 */
export async function provenUnpaid(state: ConsolidationState): Promise<ConsolidationState | null> {
  const step = paymentStep(state);
  const record = step?.execution?.via === "safe" && state.metadata?.safe?.proposals?.[step.execution.batchId];
  // One that was sent again can have an earlier try that this request says nothing about.
  if (!step || !record || state.payment?.earlierTries?.length) return null;
  const next = structuredClone(state);
  try {
    const outcome = await settleSubmitted(step, next, undefined, record.safeTxHash, true);
    if (outcome.kind !== "none" || !outcome.isProven) return null;
  } catch (error) {
    console.warn(`[execution] can't prove that payment ${step.id} wasn't sent`, error);
    return null;
  }
  const clean = { attempt: undefined, retryHints: undefined, transactionHash: undefined };
  next.plan = next.plan.map((planStep) => (planStep.id === step.id ? { ...planStep, ...clean } : planStep));
  const result = next.results[step.id];
  if (result) next.results = { ...next.results, [step.id]: { ...result, transactionHash: undefined } };
  return next;
}

/** How long a payment that the network has pending is waited for before the run pauses. */
const PENDING_PAYMENT_TIMEOUT_MS = 5 * 60_000;

/**
 * Waits for the first transaction of the payment that the network knows and hasn't mined yet. True when there was
 * one and it was mined; false when there is none, it can't be read, or it didn't get mined in time.
 */
async function waitForPendingPayment(step: TransactionStep): Promise<boolean> {
  const sent = (step.attempt?.sent ?? []).filter((entry) => !entry.cancelled).map((entry) => entry.hash);
  const hashes = [...new Set([...sent, step.transactionHash].filter((hash): hash is Hex => hash !== undefined))];
  const client = getPublicClient(step.chainId);
  for (const hash of hashes) {
    let pending: boolean;
    try {
      const tx = await retryOnRateLimit(() => client.getTransaction({ hash }));
      pending = tx.blockNumber === null;
    } catch {
      continue; // unknown to this node
    }
    if (!pending) continue;
    try {
      await waitForTransactionReceipt(client, { hash, timeout: PENDING_PAYMENT_TIMEOUT_MS });
      return true;
    } catch (error) {
      console.warn(`[execution] payment ${hash} is still pending`, error);
      return false;
    }
  }
  return false;
}

/**
 * Goes on with what a Safe or smart wallet already submitted, without building
 * the step again: quotes and simulations can fail while the real transaction is
 * fine. Returns null when there is something left to build and send.
 */
async function finishSubmitted(
  members: TransactionStep[],
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
): Promise<StepResult[] | null> {
  const step = members[0];
  const hooks = buildBatchSendHooks(members, state, walletClient, opts);
  // As executeOmnibridgeDeposit does: the wait step needs the balance from before the deposit lands.
  const { token, walletAddress } = step.outputToken;
  const isDeposit = step.type === "gnosis-bridge" && step.chainId !== gnosis.id;
  if (isDeposit) {
    const baseline = (await getTokenBalance(gnosis.id, walletAddress, token)).toString();
    // One saved before counts when somebody else executed it since: by now the money may be there already.
    step.deliveryBaseline ??= baseline;
    const { gate } = hooks;
    const isNow = async <T>(permission: Promise<T>): Promise<T> => {
      const given = await permission;
      step.deliveryBaseline = baseline;
      return given;
    };
    hooks.gate = {
      ...gate,
      ask: (request, price) => isNow(gate.ask(request, price)),
      askCalls: (request) => isNow(gate.askCalls(request)),
    };
  }
  let hash: string | null = null;
  if (step.execution?.via === "safe") {
    hash = await resumeProposal(walletClient, step.type, step, state, hooks);
  } else {
    let waited = false;
    for (const item of step.type === "gas-topup" ? depositOrder(step).keys() : [0]) {
      const smartHooks = buildSmartStepHooks(step, state, opts, item);
      const bundle = smartHooks.getBundle();
      if (bundle?.status !== "sent") continue;
      await waitForBundle(walletClient, step.type, bundle, smartHooks, hooks.gate);
      waited = true;
    }
    if (!waited) return null;
    const outcome = await settleSubmitted(step, state, walletClient);
    if (outcome.kind === "open") return null;
    if (outcome.kind !== "settled") {
      throw new SendUncertainError(`Can't tell whether step ${step.id} was sent completely`);
    }
    hash = outcome.hash;
  }
  if (!hash) return null;
  // The wallet, the Safe service or another RPC can know the outcome before ours does.
  await waitForTransactionReceipt(getPublicClient(step.chainId), { hash: hash as Hex, timeout: 60_000 });
  const results = await settledResults(members, hash as Hex, state);
  if (!results) throw new SendUncertainError(`Can't read the receipt of step ${step.id}`);
  return results;
}

/** Results of steps whose transaction is known to be theirs, or null when its receipt can't be read. */
async function settledResults(
  members: TransactionStep[],
  hash: Hex,
  state: ConsolidationState,
): Promise<StepResult[] | null> {
  const step = members[0];
  const record = step.execution?.via === "safe" ? state.metadata?.safe?.proposals?.[step.execution.batchId] : undefined;
  if (members.length === 1) {
    const outcome = await tryReconcileFromChain({ ...members[0], transactionHash: hash }, state, true);
    return outcome?.kind === "success" ? [outcome.result] : null;
  }
  try {
    const receipt = await retryOnRateLimit(() => getPublicClient(members[0].chainId).getTransactionReceipt({ hash }));
    noteBlock(hash, receipt);
    const logs = (receipt.logs ?? []) as Log[];
    const own = record ? logsOfRequest(logs, record.safeAddress, versionsOf(record)) : logs;
    return receipt.status === "success" ? batchResults(members, hash, own) : null;
  } catch {
    return null;
  }
}

/** The attempt of a step that pauses with SEND_UNCERTAIN, with a note that the user was told. */
function reportedAttempt(step: TransactionStep, accounts: AccountsMap): SendAttempt | undefined {
  // A smart wallet's bundle has nowhere else to keep that note.
  // Waits and claims of the first version were saved without inputs.
  const smart = isSmartAccount(accounts, (step.inputTokens[0] ?? step.outputToken).walletAddress);
  const attempt = step.attempt ?? (smart ? { startedAt: Date.now(), sent: [], isNote: true as const } : undefined);
  if (!attempt) return undefined;
  const { isUnasked: _, ...asked } = attempt;
  return { ...asked, reported: true };
}

/** The attempt a step keeps when it fails with `error`. */
function attemptAfter(error: unknown, step: TransactionStep, accounts: AccountsMap): SendAttempt | undefined {
  if (error instanceof SendUncertainError) return reportedAttempt(step, accounts);
  // The wallet wasn't asked, so what is left is from earlier requests, and the step came past those.
  if (error instanceof RunNotSavedError && step.attempt) return { ...step.attempt, reported: true, isUnasked: true };
  return step.attempt;
}

/**
 * Before such an error is shown: what it is about, whether a node shows that it is still waiting, and whether the person
 * just chose to send the step again.
 */
async function describeUnsure(error: unknown, members: TransactionStep[], state: ConsolidationState): Promise<void> {
  if (!(error instanceof SendUncertainError)) return;
  const ids = members.map(({ id }) => id);
  // Of an earlier version only the run itself tells what it sent.
  importOldSends(
    [state],
    undefined,
    ids.map((id) => `${state.id}:${id}`),
  );
  error.sends = openOf(state.id, ids).map(({ id }) => id);
  // Nothing was asked since the person chose to send it again, so that can't be done. One that the answer didn't name,
  // because it is remembered in another way by now, is a new question.
  const { sendAgain, sendAgainAt = 0 } = members[0];
  const isAnswered = sendAgain !== undefined && error.sends.every((id) => sendAgain.includes(id));
  error.isRepeated = isAnswered && !wasAskedSince(state.id, ids, sendAgainAt);
  if (error instanceof NonceIgnoredError || hasOtherOwners(members[0])) return;
  error.isWaiting = await areWaiting(state.id, ids);
}

/** Going on after a question doesn't take back that the person chose to send the step again. */
function errorOf(cause: unknown, { sendAgain }: TransactionStep): TransactionError {
  const error = createTransactionError(cause);
  return sendAgain && isQuestion(error) ? { ...error, sendAgain } : error;
}

/** Pauses before anything is sent; every member fails, so Retry and Skip treat the batch as a whole. */
function pauseOnEarlierSend(
  state: ConsolidationState,
  index: number,
  members: TransactionStep[],
  earlierCause: unknown,
): void {
  const cause = forPayment(members[0], earlierCause);
  const error = errorOf(cause, members[0]);
  const uncertain = cause instanceof SendUncertainError;
  const accounts = toAccountsMap(state.accounts);
  for (const member of members) {
    state.plan = state.plan.map((planStep) =>
      planStep.id === member.id
        ? {
            ...planStep,
            status: "failed" as const,
            error,
            ...(uncertain ? { attempt: reportedAttempt(member, accounts) } : {}),
          }
        : planStep,
    );
    state.results = {
      ...state.results,
      [member.id]: {
        stepId: member.id,
        status: "failed",
        chainId: member.chainId,
        error,
        transactionHash: member.attempt?.sent.at(-1)?.hash ?? member.transactionHash,
      },
    };
  }
  state.status = "paused";
  state.currentStepIndex = index;
  state.updatedAt = Date.now();
}

/**
 * Outcome of probing the chain for a step's prior broadcast.
 *
 * - `success`: receipt found with status=success; we have a derived `StepResult`.
 * - `reverted`: receipt found with status=reverted; the nonce was consumed on-chain.
 *   Caller should clear `retryHints` so the next attempt uses a fresh nonce.
 * - `not-found`: receipt not yet indexed; tx may still be pending or never broadcast.
 *   Caller should keep `retryHints` for same-nonce replay.
 * - `nonce-consumed-other`: our hash isn't on chain but the wallet's next-nonce has
 *   advanced past `retryHints.nonce` — something else (cancellation, manual speedup)
 *   consumed the nonce. We can't safely retry without user intervention.
 * - `unknown`: the receipt doesn't show whether this was the step's payment or
 *   only the approval before it. Pauses.
 * - `rpc-error`: probe failed even after rate-limit retries; treat as `not-found` for
 *   safety (keep `retryHints`, replay same-nonce — replay will either land or come
 *   back with another probe opportunity).
 */
export type ReconcileOutcome =
  | { kind: "success"; result: StepResult }
  | { kind: "reverted"; blockNumber?: bigint }
  | { kind: "not-found" }
  | { kind: "nonce-consumed-other" }
  | { kind: "unknown" }
  | { kind: "rpc-error" };

/**
 * Whether a mined receipt plausibly belongs to this step's expected contract
 * interaction.
 *
 * EOA and Safe steps match on the OUTER `to` (the target contract, or the
 * Safe whose execTransaction wraps the inner calldata). Smart-account steps
 * can't: the outer tx is a UserOperation submitted via the ERC-4337
 * EntryPoint (or a bundler multiplexer), so the receipt's `to` is never the
 * target — and, critically, outer receipt success does NOT imply the inner
 * call succeeded (the EntryPoint tx succeeds even when the UserOp's call
 * reverted). For smart steps the discriminator is therefore LOG-based: a
 * genuine burn/deposit/shield always emits ≥1 event FROM the expected
 * contract, and its absence covers both "unrelated tx" and "inner revert".
 */
function receiptMatchesTarget(
  receipt: { to?: Address | null; logs?: { address: Address }[] },
  expectedTo: Address | undefined,
  execution: TransactionStep["execution"],
): boolean {
  const emitted = expectedTo && (receipt.logs ?? []).some((log) => isAddressEqual(log.address, expectedTo));
  if (execution?.via === "smart") return expectedTo ? emitted === true : true;
  // A wallet can route the call through another contract. The withdraw before an
  // exit also leaves events from legacy USDC, so those don't tell the two apart.
  if (emitted && !isAddressEqual(expectedTo, USDC_ON_XDAI)) return true;
  const target = execution?.via === "safe" ? execution.safeAddress : expectedTo;
  const receiptTo = receipt.to;
  if (!target || !receiptTo) return true;
  return isAddressEqual(receiptTo, target);
}

/**
 * For a receipt without any sign of the step's payment. It is proven to be
 * another transaction (the approval or withdraw before it) when it has logs, or
 * went straight to a contract those go to. Some RPCs leave the logs out; `to`
 * is always there for a call.
 */
function withoutPayment(step: TransactionStep, receipt: { to?: Address | null; logs?: unknown[] }): ReconcileOutcome {
  const { to } = receipt;
  const earlierCalls = [...step.inputTokens.map(({ token }) => token), USDC_TRANSMUTER];
  const other = (receipt.logs ?? []).length > 0 || !to || earlierCalls.some((target) => isAddressEqual(target, to));
  return { kind: other ? "reverted" : "unknown" };
}

/**
 * Whether the wallet that sent `hash` used more than the next nonce since. An earlier version saved the hash of an
 * approval, and its payment went out at a later nonce, maybe unseen; so that may be paid. Also true when it can't be
 * read.
 */
async function sentMoreAfter(client: ReturnType<typeof getPublicClient>, hash: Hex): Promise<boolean> {
  try {
    const { from, nonce } = await retryOnRateLimit(() => client.getTransaction({ hash }));
    if (!from || typeof nonce !== "number" || usesOwnNonces(from)) return true;
    const latest = await retryOnRateLimit(() => client.getTransactionCount({ address: from, blockTag: "latest" }));
    return latest > nonce + 1;
  } catch (error) {
    console.warn(`[execution] can't read what was sent after ${hash}`, error);
    return true;
  }
}

/**
 * Whether the hash an earlier version saved for a swap is the swap: that
 * version also saved the hash of an approval that took too long.
 */
function isSwap(step: TransactionStep, receipt: { to?: Address | null; logs?: unknown[] }): "yes" | "no" | "unknown" {
  const tokens = new Set(step.inputTokens.filter(({ amount }) => amount > 0n).map(({ token }) => token.toLowerCase()));
  if (tokens.size !== 1) return "unknown"; // one of several swaps
  if (tokens.has(zeroAddress)) return "yes"; // nothing to approve, so it was the only call
  const logs = (receipt.logs ?? []) as Log[];
  if (logs.length === 0) {
    // The RPC left them out. A normal wallet sends an approval straight to the token.
    const toToken = receipt.to && tokens.has(receipt.to.toLowerCase());
    return step.execution || toToken ? "unknown" : "yes";
  }
  const shown = shownInLogs(step, logs, step.inputTokens[0].walletAddress);
  if (shown === undefined) return "unknown";
  return shown === "spent" ? "yes" : "no";
}

/**
 * Probes the chain for a step that already has an on-chain tx hash from a prior
 * attempt. Decides whether to short-circuit with a success result, fall through
 * to a fresh-nonce broadcast, fall through to a same-nonce replay, or pause for
 * user intervention.
 *
 * Returns `null` when the step has no prior hash (fresh attempt).
 *
 * `known` says the hash is certainly this step's last call, so its receipt
 * isn't checked for that: a wallet or co-signer may route it through another
 * contract, and reading that as "not ours" would send it again.
 */
async function tryReconcileFromChain(
  step: TransactionStep,
  state: ConsolidationState,
  known = false,
): Promise<ReconcileOutcome | null> {
  const hash = step.transactionHash;
  if (!hash) return null;

  const client = getPublicClient(step.chainId);
  let receipt: Awaited<ReturnType<typeof client.getTransactionReceipt>>;
  try {
    receipt = await retryOnRateLimit(() => client.getTransactionReceipt({ hash: hash as `0x${string}` }));
    noteBlock(hash as Hex, receipt);
  } catch (error) {
    const name = (error as { name?: string } | null | undefined)?.name;
    if (name === "TransactionReceiptNotFoundError") {
      // Tx hash unknown to chain. Could be: still pending in mempool, never
      // broadcast, or replaced at the same nonce by another tx (wallet
      // cancellation / manual speedup). Probe the wallet's next-nonce to
      // distinguish "still ours to retry" from "consumed by something else".
      // Smart-account steps: the outer tx is a UserOperation sent by the
      // EntryPoint/bundler, so the account's own eth_getTransactionCount never
      // advances — the nonce probe cannot distinguish anything. (The smart
      // path also never sets retryHints, so this guard is belt-and-braces.)
      if (step.execution?.via === "smart") {
        return { kind: "not-found" };
      }
      if (step.retryHints?.nonce !== undefined) {
        // For Safe steps the on-chain tx is the owner EOA's execTransaction —
        // probing the Safe's eth_getTransactionCount would be meaningless
        // (contract nonce ≠ account nonce) and could false-positive.
        const proposal =
          step.execution?.via === "safe" ? state.metadata?.safe?.proposals?.[step.execution.batchId] : undefined;
        const broadcaster =
          step.execution?.via === "safe"
            ? (proposal?.executor ?? step.execution.executorAddress ?? step.execution.ownerAddress)
            : (step.inputTokens[0]?.walletAddress ?? step.outputToken.walletAddress);
        try {
          const latest = await retryOnRateLimit(() =>
            client.getTransactionCount({ address: broadcaster, blockTag: "latest" }),
          );
          if (latest > step.retryHints.nonce) {
            return { kind: "nonce-consumed-other" };
          }
        } catch {
          // Nonce probe failed; fall back to "not-found" (safer — caller will
          // keep retryHints and same-nonce replay).
        }
      }
      return { kind: "not-found" };
    }
    console.warn("[execution] reconcile-from-chain RPC failed; preserving retryHints for same-nonce replay", error);
    return { kind: "rpc-error" };
  }

  if (receipt.status !== "success") return { kind: "reverted", blockNumber: receipt.blockNumber };
  const { execution } = step;
  const record = execution?.via === "safe" ? state.metadata?.safe?.proposals?.[execution.batchId] : undefined;
  // It can have executed other requests of the Safe too, and their money isn't this step's.
  if (record && receipt.logs) {
    receipt = { ...receipt, logs: logsOfRequest(receipt.logs, record.safeAddress, versionsOf(record)) };
  }

  // It is another transaction than the payment, like the approval before it. A normal wallet's payment may have gone
  // out after it unseen. (A Safe's nonce and a smart wallet's bundle tell that otherwise.)
  const another = async (outcome: ReconcileOutcome): Promise<ReconcileOutcome> => {
    if (outcome.kind !== "reverted" || step.execution) return outcome;
    return (await sentMoreAfter(client, hash as Hex)) ? { kind: "unknown" } : outcome;
  };

  // Receipt success — derive per-step result.
  switch (step.type) {
    case "swap": {
      const swapped = known ? "yes" : isSwap(step, receipt);
      if (swapped !== "yes") return swapped === "no" ? another({ kind: "reverted" }) : { kind: "unknown" };
      // `receipt.logs ?? []` defends against flaky RPCs that return a
      // success receipt without the logs array. `deriveSwapOutputAmount`
      // itself already falls back to the quoted amount when logs are empty.
      const amount = deriveSwapOutputAmount(receipt.logs ?? [], step.outputToken);
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount, provenance: step.id },
        },
      };
    }
    case "route": {
      const data = step.route;
      const logs = (receipt.logs ?? []) as Log[];
      // The hash must be the route tx itself: a burn route's must have emitted
      // the DepositForBurn (the attestation reads it), a payout's must have
      // delivered to the recipient. Anything else (e.g. the approve) is
      // unrelated to this step.
      if (!known && (!data || routeDeliveredAmount(step, data, logs) === null)) {
        return another(withoutPayment(step, receipt));
      }
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: {
            ...step.outputToken,
            amount: data ? await routeOutputAmount(step, data, logs) : step.outputToken.amount,
            provenance: step.id,
          },
        },
      };
    }
    case "bridge": {
      // Defensive discriminator: a bridge step's `transactionHash` should
      // only ever point to a CCTP burn (the call routed to TokenMessenger),
      // never to the preceding USDC approve. The send-calls per-iteration
      // scoping fix ensures this in normal flow, but a stale hash could
      // still arrive here from older persisted state. If the receipt's `to`
      // isn't the TokenMessenger, treat the prior tx as unrelated to this
      // step — return `reverted` so the executor clears retryHints (the
      // leaked approve's nonce was already consumed on chain) and falls
      // through to a fresh burn broadcast.
      // Safe steps go on-chain as execTransaction TO the Safe itself, not to
      // the TokenMessenger; smart-account steps match on logs instead (see
      // receiptMatchesTarget).
      if (!known && !receiptMatchesTarget(receipt, tokenMessenger[step.chainId], step.execution)) {
        return another(withoutPayment(step, receipt));
      }
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, provenance: step.id },
        },
      };
    }
    case "claim": {
      const attestations = state.metadata?.attestations;
      const amount =
        attestations && attestations.length > 0
          ? attestations.reduce(
              (sum, a) =>
                sum +
                BigInt(a.decodedMessage.decodedMessageBody.amount) -
                BigInt(a.decodedMessage.decodedMessageBody.feeExecuted),
              0n,
            )
          : step.outputToken.amount;
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount, provenance: step.id },
        },
      };
    }
    case "transfer": {
      const amount = transferAmount(step);
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount, provenance: step.id },
        },
      };
    }
    case "gnosis-bridge": {
      // Same defensive discriminator as "bridge": the recorded hash must point
      // at the bridging call — the USDC egress `transferAndCall` on the legacy
      // USDC token, the direct-route egress `relayTokens` on the home
      // Omnibridge, or the ingress relay on the foreign Omnibridge — never at
      // a preceding approve or transmuter withdraw.
      const inputToken = step.inputTokens[0]?.token;
      const isUsdcEgress = inputToken !== undefined && isAddressEqual(inputToken, USDC[gnosis.id]);
      const expectedTo =
        step.chainId === gnosis.id ? (isUsdcEgress ? USDC_ON_XDAI : HOME_OMNIBRIDGE) : FOREIGN_OMNIBRIDGE;
      if (!known && !receiptMatchesTarget(receipt, expectedTo, step.execution)) {
        return another(withoutPayment(step, receipt));
      }
      const { deposit: amount } = bridgeAmounts(step.inputTokens, step.bridgeFeeMode);

      // Ingress deposits normally persist their delivery record (pre-deposit
      // delivered-token baseline) from executeOmnibridgeDeposit. When the
      // executor died between broadcast and that write, reconcile must
      // reconstruct it or the downstream gnosis-wait fails with "No Omnibridge
      // deposits found" while the funds are in flight. The same goes for a
      // Safe's deposit that another owner executed. Runs of earlier versions
      // didn't save the baseline; assume 0 so the wait completes once the
      // receiver's balance covers the deposited amount — for a consolidation
      // intermediate wallet that balance is overwhelmingly bridge-delivered
      // funds.
      let metadataPatch: StepResult["metadataPatch"];
      if (step.chainId !== gnosis.id) {
        const deliveries = state.metadata?.omnibridge?.deliveries ?? [];
        if (!deliveries.some((d) => d.txHash === hash)) {
          metadataPatch = {
            omnibridge: {
              ...state.metadata?.omnibridge,
              deliveries: [
                ...deliveries,
                {
                  txHash: hash,
                  toAddress: step.outputToken.walletAddress,
                  tokenAddress: step.outputToken.token,
                  baselineUnits: step.deliveryBaseline ?? "0",
                  minDeliveredUnits: amount.toString(),
                },
              ],
            },
          };
        }
      }

      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount, provenance: step.id },
          ...(metadataPatch ? { metadataPatch } : {}),
        },
      };
    }
    case "gnosis-claim": {
      const claims = state.metadata?.omnibridge?.claims;
      const amount =
        claims && claims.length > 0
          ? claims.reduce((sum, claim) => sum + BigInt(claim.amount), 0n)
          : step.outputToken.amount;
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount, provenance: step.id },
        },
      };
    }
    case "shield": {
      // Same defensive discriminator as "bridge": the recorded hash must point
      // at the RailgunSmartWallet shield call, not the preceding ERC20 approve.
      // (Shield steps are never Safe/smart-executed — planning gates them —
      // but the guard keeps the discriminator honest if that ever changes.)
      if (!known && !receiptMatchesTarget(receipt, RAILGUN_PROXY[step.chainId], step.execution)) {
        return another(withoutPayment(step, receipt));
      }
      const total = step.inputTokens.reduce((sum, t) => sum + t.amount, 0n);
      const amount = total - (total * RAILGUN_SHIELD_FEE_BPS) / BPS_DENOMINATOR;
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount, provenance: step.id },
        },
      };
    }
    case "gas-topup": {
      const value =
        step.attempt?.sent.find((sent) => sent.hash === hash)?.gasDepositWei ??
        state.metadata?.smart?.bundles?.[bundleKey(step)]?.gasDepositWei;
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, amount: value ?? step.outputToken.amount, provenance: step.id },
        },
      };
    }
    default:
      return {
        kind: "success",
        result: {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          transactionHash: hash,
          actualOutput: { ...step.outputToken, provenance: step.id },
        },
      };
  }
}

/**
 * Filters out tokens with zero amounts and validates at least one token remains
 * @param tokens - Array of tokens to filter
 * @param stepId - Step ID for error message
 * @param stepType - Step type for error message
 * @returns Non-empty array of tokens with amounts > 0
 * @throws {Error} If all tokens have zero amounts
 */
function filterZeroAmounts(
  tokens: readonly TokenAmount[],
  stepId: string,
  stepType: string,
): [TokenAmount, ...TokenAmount[]] {
  const nonZeroTokens = tokens.filter((t) => t.amount > 0n);

  if (nonZeroTokens.length === 0) {
    throw new Error(`Cannot execute ${stepType} with zero input amounts for step ${stepId}`);
  }

  return nonZeroTokens as [TokenAmount, ...TokenAmount[]];
}

/**
 * Re-quote a swap step against Delora right before execution.
 *
 * Called unconditionally for every swap step (no staleness gate) so the UI
 * surfaces the most up-to-date output amount — and any delta vs the
 * previously displayed value — before signing. Note that execution fetches
 * its own quote again inside `buildDeloraCalls` (the Delora quote *is* the
 * executable calldata); drift between the displayed and executed quote is
 * bounded on-chain by the quote's `minOutputAmount`.
 *
 * Best-effort: if the quote request fails (RPC/Delora outage), the original
 * step is returned and execution proceeds with the previously cached quote.
 *
 * @param step - The swap step to refresh
 * @returns Step with fresh quote, or the original step on quote failure
 */
async function refreshSwapQuote(step: TransactionStep): Promise<TransactionStep> {
  if (step.type === "route") {
    // Best-effort like swaps: a failed or partial re-search keeps the planned
    // numbers, and executeStep's own re-search decides whether to proceed.
    try {
      const quote = await quoteRouteStep(step, step.inputTokens);
      return quote ? withRouteQuote(step, quote) : step;
    } catch (error) {
      console.warn("[execution] route re-search failed; proceeding with planned amounts", error);
      return step;
    }
  }
  if (step.type !== "swap") {
    return step;
  }

  try {
    return await withSwapQuote(step);
  } catch (error) {
    // Transient re-quote failure: proceed on the planned numbers — the swap's
    // on-chain minOutputAmount floor (from the execution-time quote) still
    // protects the funds. Rate limits surface later via executeDeloraSwap.
    console.warn("[execution] swap quote refresh failed; proceeding with planned amounts", error);
    return step;
  }
}

/** The least a fresh quote may give of the planned amount before the person has to agree. */
const driftFloor = (planned: bigint): bigint => planned - (planned * QUOTE_DRIFT_TOLERANCE_BPS) / 10_000n;

/** Preserve the rate approved on saved runs, including their later swaps. */
function swapTerms(step: TransactionStep, inputs: TokenAmount[]): TokenAmount[] {
  return step.firstMoveFees ? inputs : inputs.map((input) => ({ ...input, legacySwapFee: true }));
}

async function withSwapQuote(step: TransactionStep): Promise<TransactionStep> {
  const freshQuote = await getSwapQuote(swapTerms(step, step.inputTokens), step.outputToken);
  return { ...step, outputToken: { ...freshQuote, provenance: step.id }, quotedAt: Date.now() };
}

/** Puts a step's new amount in the steps that use it. */
async function carryOn(step: TransactionStep, state: ConsolidationState): Promise<void> {
  const index = state.plan.findIndex((planStep) => planStep.id === step.id);
  if (index >= 0) state.plan = (await recalculatePlan(state, index, step.outputToken)).plan;
}

/**
 * Quotes the swaps of a Safe's request again when it has to be made anew,
 * possibly days later. The plan gets the new amounts either way, in place. One
 * that fell too far throws before anything is signed, so the person sees it
 * first; the next retry goes on from the new amounts.
 */
async function requoteSwaps(members: TransactionStep[], state: ConsolidationState): Promise<void> {
  // All of them first: without one of the quotes nothing changes.
  const swaps = [];
  for (const step of members) {
    if (step.type !== "swap") continue;
    swaps.push({ step, planned: step.outputToken.amount, quoted: await withSwapQuote(step) });
  }
  let drift: QuoteDriftError | undefined;
  for (const { step, planned, quoted } of swaps) {
    Object.assign(step, { outputToken: quoted.outputToken, quotedAt: quoted.quotedAt });
    await carryOn(step, state);
    const { amount } = step.outputToken;
    if (amount < driftFloor(planned)) drift ??= new QuoteDriftError(step, planned, amount);
  }
  if (drift) throw drift;
}

/**
 * A route step's legs re-derived from its inputs, which recalculation or
 * pruning may have changed since planning: each leg takes the sum of the
 * inputs in its token, and legs left with nothing are dropped.
 */
function routeLegsForInputs(data: RouteStepData, inputs: readonly TokenAmount[]): RouteStepData["legs"] {
  return data.legs.flatMap((leg) => {
    const matching = inputs.filter((input) => isAddressEqual(input.token, leg.input.token));
    const amount = totalOf(matching);
    if (amount === 0n) return [];
    const input = { ...matching[0], amount };
    if (input.provenance !== undefined) input.feeEligible = eligibleOf(matching);
    return [{ ...leg, input }];
  });
}

/** Whether the step's routes were searched for exactly its current inputs. */
function routeLegsMatchInputs(step: TransactionStep, data: RouteStepData): boolean {
  const derived = routeLegsForInputs(data, step.inputTokens);
  return (
    derived.length === data.legs.length && derived.every((leg, i) => leg.input.amount === data.legs[i].input.amount)
  );
}

interface RouteQuote {
  legs: RouteStepData["legs"];
  /**
   * Fresh output in the step's `outputToken` terms: net of the Octocash fee,
   * and for burn endings also net of the CCTP fee (the minted USDC), so it is
   * compared like for like with the planned `outputToken.amount`.
   */
  output: bigint;
}

/**
 * Re-searches every leg of a route step for `inputs` with our own router.
 * Returns null when a leg has no route, or the search ran on another Settler.
 */
async function quoteRouteStep(step: TransactionStep, inputs: readonly TokenAmount[]): Promise<RouteQuote | null> {
  const data = step.route;
  if (!data) return null;
  const legs = routeLegsForInputs(data, inputs);
  if (legs.length === 0) return null;
  const maxFeePerGas = await fetchMaxFeePerGas(step.chainId);
  const target: Omit<TokenAmount, "amount"> = {
    token: data.outputToken,
    chainId: step.chainId,
    walletAddress: data.ending.kind === "payout" ? data.ending.recipient : data.ending.mintRecipient,
    symbol: step.outputToken.symbol,
    decimals: step.outputToken.decimals,
  };
  // A guard that fails between the pre-send check and this search reads as "no route" here.
  const quotes = await Promise.all(
    legs.map((leg) =>
      getOwnQuote(swapTerms(step, [leg.input])[0], target, { maxFeePerGas }).catch((error: unknown) => {
        if ((error as { name?: unknown } | null)?.name === "SettlerUnavailableError") return null;
        throw error;
      }),
    ),
  );
  const fresh: { leg: RouteStepData["legs"][number]; quote: NonNullable<(typeof quotes)[number]> }[] = [];
  for (const [i, quote] of quotes.entries()) {
    if (!quote || !isAddressEqual(quote.settler, data.settler)) return null;
    fresh.push({ leg: legs[i], quote });
  }
  const net = fresh.reduce((sum, { quote }) => sum + quote.output.amount, 0n);
  const output =
    data.ending.kind === "burn" ? net - (await getBridgeFee(net, step.chainId, data.ending.destinationChainId)) : net;
  return { legs: fresh.map(({ leg, quote }) => ({ input: leg.input, route: quote.route })), output };
}

/** The step with its routes and displayed output replaced by a fresh quote. */
function withRouteQuote(step: TransactionStep, quote: RouteQuote): TransactionStep {
  if (!step.route) return step;
  return {
    ...step,
    route: { ...step.route, legs: quote.legs },
    outputToken: { ...step.outputToken, amount: quote.output },
    quotedAt: Date.now(),
  };
}

/**
 * Pre-send checks of a route step, mutating it in place (like the swap case's
 * native adjustment) so the executor's step record keeps what was sent:
 *
 * 1. The Settler guard: the registry must still point at the step's pinned
 *    Settler. Otherwise the cached guard is dropped and the plan pauses with
 *    `QuoteDriftError` reason `settler-changed` — nothing is built or sent.
 * 2. Unless the routes are fresh (searched within `SWAP_QUOTE_STALE_MS` for
 *    exactly the current inputs) or `force`d, every leg is re-searched. A leg
 *    without a route, or a summed output below planned × (1 − SLIPPAGE_LIMIT),
 *    pauses with `QuoteDriftError` after adopting the fresh numbers; anything
 *    else adopts the fresh routes and proceeds.
 *
 * Drift compares `outputToken.amount` terms on both sides: net of the
 * Octocash fee, and for burns net of the CCTP fee as well (see {@link RouteQuote}).
 */
async function prepareRouteForExecution(step: TransactionStep, data: RouteStepData, force = false): Promise<void> {
  const live = await getLiveSettler(step.chainId);
  if (!live || !isAddressEqual(live, data.settler)) {
    invalidateLiveSettler(step.chainId);
    throw new QuoteDriftError(step, step.outputToken.amount, step.outputToken.amount, "settler-changed");
  }

  const fresh =
    step.quotedAt !== undefined && Date.now() - step.quotedAt < SWAP_QUOTE_STALE_MS && routeLegsMatchInputs(step, data);
  if (fresh && !force) return;

  // Baseline first: it reads the planned legs, which the fresh quote replaces.
  const planned = await routeDriftBaseline(step, data);
  const quote = await quoteRouteStep(step, step.inputTokens);
  if (!quote) throw new QuoteDriftError(step, planned, 0n, "no-route");
  Object.assign(step, withRouteQuote(step, quote));
  if (quote.output < driftFloor(planned)) throw new QuoteDriftError(step, planned, quote.output);
}

/**
 * The output the step's last search promised for its CURRENT inputs: each
 * leg's quoted output (net of the Octocash fee) scaled by current ÷ searched
 * input, so inputs trimmed for gas or pruned after a failed dependency are not
 * mistaken for a price move. Burns are then net of the CCTP fee, matching
 * {@link RouteQuote}.
 */
async function routeDriftBaseline(step: TransactionStep, data: RouteStepData): Promise<bigint> {
  let net = 0n;
  for (const leg of routeLegsForInputs(data, step.inputTokens)) {
    const searched = data.legs.find((l) => isAddressEqual(l.input.token, leg.input.token));
    if (!searched || searched.input.amount === 0n) continue;
    const searchedNet = netRouteOutput(searched.route, !step.firstMoveFees);
    net += (searchedNet * leg.input.amount) / searched.input.amount;
  }
  if (data.ending.kind !== "burn") return net;
  return net - (await getBridgeFee(net, step.chainId, data.ending.destinationChainId));
}

const depositForBurnEvent = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);

/** Amounts burned by the TokenMessenger in `logs`, or null when it emitted no DepositForBurn. */
function burnedAmount(chainId: number, logs: Log[]): bigint | null {
  const messenger = tokenMessenger[chainId];
  if (!messenger) return null;
  const burns = parseEventLogs({ abi: depositForBurnEvent, eventName: "DepositForBurn", logs }).filter((log) =>
    isAddressEqual(log.address, messenger),
  );
  return burns.length > 0 ? burns.reduce((sum, log) => sum + log.args.amount, 0n) : null;
}

const wethWithdrawalEvent = parseAbi(["event Withdrawal(address indexed src, uint256 wad)"]);

const isNativeToken = (token: Address) => isAddressEqual(token, zeroAddress) || isAddressEqual(token, SETTLER_NATIVE);

/**
 * What a route step's receipt logs prove it delivered, or null when they hold
 * no such evidence (no quoted fallback):
 * - burns: the TokenMessenger's `DepositForBurn` amount (before Circle's fee);
 * - native payouts: the wrapped-native `Withdrawal` by Settler (the unwrap,
 *   which runs after the fee, so it is the net payout);
 * - ERC-20 payouts: Transfers of the output token to the recipient.
 */
function routeDeliveredAmount(step: TransactionStep, data: RouteStepData, logs: Log[]): bigint | null {
  if (data.ending.kind === "burn") return burnedAmount(step.chainId, logs);
  if (isNativeToken(data.outputToken) || isNativeToken(step.outputToken.token)) {
    const wrapped = SWAP_VENUES[step.chainId]?.wrappedNative;
    if (!wrapped) return null;
    const unwraps = parseEventLogs({ abi: wethWithdrawalEvent, eventName: "Withdrawal", logs }).filter(
      (log) => isAddressEqual(log.address, wrapped) && isAddressEqual(log.args.src, data.settler),
    );
    return unwraps.length > 0 ? unwraps.reduce((sum, log) => sum + log.args.wad, 0n) : null;
  }
  const sent = sumTransfersToWallet(logs, { ...step.outputToken, walletAddress: data.ending.recipient });
  return sent > 0n ? sent : null;
}

/**
 * A route step's `actualOutput` amount, in its `outputToken` units: for burns
 * the burned amount minus the CCTP fee (the destination amount, like bridge
 * steps), else the delivered amount. Without evidence in the logs, or when the
 * fee lookup fails after a mined tx, it keeps the planned amount.
 */
async function routeOutputAmount(step: TransactionStep, data: RouteStepData, logs: Log[]): Promise<bigint> {
  const delivered = routeDeliveredAmount(step, data, logs);
  if (delivered === null) {
    console.warn("[route] No delivery found in the route receipt; falling back to the planned amount.");
    return step.outputToken.amount;
  }
  if (data.ending.kind !== "burn") return delivered;
  try {
    return delivered - (await getBridgeFee(delivered, step.chainId, data.ending.destinationChainId, "fast"));
  } catch (error) {
    console.warn("[route] CCTP fee lookup failed after the burn; reporting the planned amount.", error);
    return step.outputToken.amount;
  }
}

/**
 * Re-estimates gas at execution time and adjusts the native token amount if the
 * planned amount can no longer be afforded (e.g. gas prices rose since planning).
 * Only intervenes when adjustedNativeAmount < selectedAmount.
 *
 * Prefers the plan's per-step `estimatedGas` units (measured via
 * `eth_simulateV1` at planning time) repriced at the current fee; falls back
 * to the static shape-based budgets when any remaining step lacks an estimate
 * (e.g. plans persisted before estimates existed).
 */
async function adjustNativeTokenForGas(
  tokens: [TokenAmount, ...TokenAmount[]],
  step: TransactionStep,
  state: ConsolidationState,
): Promise<[TokenAmount, ...TokenAmount[]]> {
  // Safe-executed steps pay no gas from the Safe's own native balance — the
  // owner EOA funds execTransaction — so nothing is reserved out of the
  // amounts here. Planning already validated the Safe's native *value* spend
  // against its balance and charged gas to the owner.
  if (step.execution?.via === "safe") return tokens;

  const nativeIdx = tokens.findIndex((t) => isAddressEqual(t.token, zeroAddress));
  if (nativeIdx < 0) return tokens;

  const nativeToken = tokens[nativeIdx];
  const chainId = step.chainId;

  // Remaining unfinished gas-consuming steps this wallet signs on this chain
  // (including the current one).
  const remainingSteps = remainingChainStepsForWallet(step, state, nativeToken.walletAddress);
  if (remainingSteps.length === 0) return tokens;

  let balance: bigint;
  let totalGasCost: bigint;
  try {
    const maxFeePerGas = await fetchMaxFeePerGas(chainId);
    if (remainingSteps.every((s) => s.estimatedGas !== undefined)) {
      const gasUnits = remainingSteps.reduce((sum, s) => sum + (s.estimatedGas?.gasUnits ?? 0n), 0n);
      totalGasCost = gasUnits * maxFeePerGas;
    } else {
      const remainingOps = estimateRemainingChainOps(step, state);
      if (remainingOps.length === 0) return tokens;
      const gasCost = await estimateChainGasCosts(chainId, remainingOps, maxFeePerGas);
      totalGasCost = gasCost.totalGasCost;
    }

    const chain = chains[chainId as keyof typeof chains];
    balance = await getNativeBalance(
      chain,
      nativeToken.walletAddress,
      transports?.[chainId as keyof typeof transports],
    );
  } catch (error) {
    // RPC failure during pre-flight gas check: log and fall back to the planned
    // amount. The transaction itself will surface a meaningful error if it
    // genuinely lacks gas.
    console.warn(`[execution] gas re-estimation failed for chain ${chainId}, proceeding with planned amounts`, error);
    return tokens;
  }

  const adjustedAmount = balance > totalGasCost ? balance - totalGasCost : 0n;
  if (adjustedAmount >= nativeToken.amount) return tokens;

  // Gas costs eat into the planned swap amount
  const adjusted = [...tokens] as [TokenAmount, ...TokenAmount[]];
  if (adjustedAmount <= 0n) {
    adjusted.splice(nativeIdx, 1);
    if (adjusted.length === 0) {
      throw new InsufficientNativeForGasError(
        `Cannot execute swap on chain ${chainId}: all native token reserved for gas (balance=${balance}, required=${totalGasCost})`,
        chainId,
        nativeToken.walletAddress,
      );
    }
  } else {
    adjusted[nativeIdx] = { ...nativeToken, amount: adjustedAmount };
  }
  return adjusted;
}

/**
 * Collects the remaining unfinished gas-consuming steps that `wallet` signs on
 * the same chain as `currentStep` (including `currentStep` itself). Gas is
 * paid per wallet, so other wallets' steps on the chain don't reserve against
 * this wallet's native balance.
 */
function remainingChainStepsForWallet(
  currentStep: TransactionStep,
  state: ConsolidationState,
  wallet: Address,
): TransactionStep[] {
  const remaining: TransactionStep[] = [];
  let foundCurrent = false;
  for (const planStep of state.plan) {
    if (planStep.id === currentStep.id) foundCurrent = true;
    if (!foundCurrent) continue;
    if (planStep.chainId !== currentStep.chainId) continue;
    if (planStep.status === "success" || planStep.status === "skipped") continue;
    if (planStep.type === "attestation" || planStep.type === "gas-topup-wait" || planStep.type === "gnosis-wait")
      continue;
    const stepWallet = planStep.inputTokens[0]?.walletAddress;
    if (!stepWallet || !isAddressEqual(stepWallet, wallet)) continue;
    remaining.push(planStep);
  }
  return remaining;
}

/**
 * Determines remaining gas-consuming operations on the same chain as the given step.
 */
export function estimateRemainingChainOps(currentStep: TransactionStep, state: ConsolidationState): OperationType[] {
  const ops: OperationType[] = [];
  const chainId = currentStep.chainId;
  let foundCurrent = false;

  for (const planStep of state.plan) {
    if (planStep.id === currentStep.id) {
      foundCurrent = true;
    }
    if (!foundCurrent) continue;
    if (planStep.chainId !== chainId) continue;
    // Only "pending", "executing", and "failed" (retry candidates) consume gas going forward.
    if (planStep.status === "success" || planStep.status === "skipped") continue;

    switch (planStep.type) {
      case "swap": {
        // One approval (ERC20 only) + one Delora swap tx per unique token
        // address (same-address entries share one quote/swap).
        const uniqueTokens = new Set(planStep.inputTokens.map((input) => input.token.toLowerCase()));
        for (const token of uniqueTokens) {
          if (!isAddressEqual(token as Address, zeroAddress)) ops.push("erc20-approval");
          ops.push("swap");
        }
        break;
      }
      case "bridge":
        if (planStep.bridgeFeeMode === "settler") ops.push("erc20-approval", "settler-route");
        else {
          if (planStep.bridgeFeeMode === "batch") ops.push("transfer-erc20");
          ops.push("cctp-approval", "cctp-burn");
        }
        break;
      case "route":
        ops.push(...routeStepOperations(planStep));
        break;
      case "claim":
        ops.push("cctp-claim");
        break;
      case "transfer": {
        const firstToken = planStep.inputTokens[0];
        if (firstToken) {
          ops.push(isAddressEqual(firstToken.token, zeroAddress) ? "transfer-native" : "transfer-erc20");
        }
        break;
      }
      case "shield":
        ops.push("erc20-approval", "shield");
        break;
      case "gnosis-bridge":
        if (planStep.bridgeFeeMode === "batch") ops.push("transfer-erc20");
        // Egress: approve + transmuter withdraw + transferAndCall; ingress:
        // approve + relayTokensAndCall.
        if (planStep.chainId === gnosis.id) {
          ops.push("erc20-approval", "omnibridge-relay", "omnibridge-relay");
        } else {
          ops.push("erc20-approval", "omnibridge-relay");
        }
        break;
      case "gnosis-claim":
        // One executeSignatures per AMB message (one message per bridge step).
        for (const _ of planStep.inputTokens) ops.push("omnibridge-claim");
        break;
    }
  }

  return ops;
}

/**
 * Execute a single transaction step
 * @param step - Transaction step
 * @param state - Consolidation state
 * @param walletClient - Wallet client
 * @returns Step result
 */
/**
 * The still-executable members of the step's Safe batch group, in plan order.
 * Members already resolved (success/failed/skipped) or whose dependencies
 * failed are excluded — the group executes with whatever remains usable.
 * Returns just `[step]` for untagged steps and singleton groups.
 */
export function getBatchGroupMembers(state: ConsolidationState, step: TransactionStep): TransactionStep[] {
  const batchId = step.execution?.batchId;
  if (!batchId) return [step];
  const members = state.plan.filter((planStep) => {
    if (planStep.execution?.batchId !== batchId) return false;
    const result = state.results[planStep.id];
    if (result?.status === "success" || result?.status === "skipped" || result?.status === "failed") return false;
    return !shouldSkipStep(planStep, state.results);
  });
  return members.length > 0 ? members : [step];
}

/**
 * Executes a multi-member atomic batch group as ONE on-chain submission:
 * every member's calls are built up front (fresh Delora calldata for swaps,
 * plain transfers as-is), concatenated in plan order, and routed through the
 * account's transport — a Safe MultiSend execTransaction, or an ERC-4337
 * wallet's atomic `wallet_sendCalls` bundle. One signature round either way;
 * members succeed together (the batch is atomic) and the caller fails them
 * together.
 *
 * Per-member output attribution: both transports preserve call order and the
 * receipt(s) carry all logs, so each member's output is summed from Transfer
 * logs of ITS output token to its recipient. Members sharing an output token
 * split the summed total proportionally to their planned amounts —
 * downstream steps on the same wallet+chain consume the sum anyway, so the
 * split only affects display granularity.
 */
async function executeAtomicBatchGroup(
  members: TransactionStep[],
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
  submitted = false,
): Promise<StepResult[]> {
  const first = members[0];
  const execution = first.execution;
  if (!execution) throw new Error("Atomic batch group requires tagged steps");
  const chainId = first.chainId;
  const batchWallet = execution.via === "safe" ? execution.safeAddress : execution.smartAddress;

  for (const member of members) {
    if (!submitted) await validateInputBalances(member, state);
  }
  // Made anew although it was submitted: the price wasn't looked at before this.
  if (submitted && execution.via === "safe") await requoteSwaps(members, state);

  const allCalls = await buildBatchCalls(members);
  const hooks = buildBatchSendHooks(members, state, walletClient, opts);
  const sendCalls = prepareStepSendCalls(walletClient, first, state, hooks);
  const [transactionHash, logs] = await sendCalls(
    "batch",
    chainId,
    batchWallet,
    allCalls,
    "atomic-steps",
    first.retryHints,
  );
  return batchResults(members, transactionHash, logs.flat() as unknown as Log[]);
}

/** Hooks for a batch, or for a step on its own. A stale Safe proposal of a batch is rebuilt as a whole. */
function buildBatchSendHooks(
  members: TransactionStep[],
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
): StepSendHooks {
  const hooks = buildStepSendHooks(members[0], state, walletClient, opts);
  if (members.length > 1 && members[0].execution?.via === "safe") {
    hooks.safe.rebuildCalls = () => rebuildSwaps(members, state);
  }
  return hooks;
}

/** New calls for a Safe's request that can't be executed any more, after a look at the price. */
async function rebuildSwaps(members: TransactionStep[], state: ConsolidationState): Promise<Call[]> {
  await requoteSwaps(members, state);
  return buildBatchCalls(members);
}

/** Builds the calls of every member of a batch, and simulates each swap. */
async function buildBatchCalls(members: TransactionStep[]): Promise<Call[]> {
  const built: Call[] = [];
  for (const member of members) {
    if (member.type === "swap") {
      const inputs = filterZeroAmounts(member.inputTokens, member.id, "swap");
      const { calls, minOutputAmount } = await buildDeloraCalls(swapTerms(member, inputs), member.outputToken);
      // Per-member delivery simulation: inner calls run with the batching
      // account as msg.sender (MultiSend delegatecall / UserOp execution),
      // which is exactly what simulateCalls models with `account`.
      await simulateSwapDelivery(
        member.chainId,
        member.inputTokens[0].walletAddress,
        calls,
        member.outputToken,
        minOutputAmount,
      );
      built.push(...calls);
    } else if (member.type === "transfer") {
      const totalAmount = transferAmount(member);
      const call: Call = isAddressEqual(member.outputToken.token, zeroAddress)
        ? { to: member.outputToken.walletAddress, data: "0x", value: totalAmount }
        : {
            to: member.outputToken.token,
            data: encodeFunctionData({
              abi: parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]),
              args: [member.outputToken.walletAddress, totalAmount],
            }),
          };
      built.push(call);
    } else {
      // Planning only groups swaps and transfers (see tagExecutionSteps).
      throw new Error(`Atomic batch group cannot contain a ${member.type} step`);
    }
  }
  return built;
}

/** Each member's result from the logs of the one transaction that executed the whole batch. */
function batchResults(members: TransactionStep[], transactionHash: string, flatLogs: Log[]): StepResult[] {
  // Attribute swap outputs: exact per distinct (output token, recipient)
  // pair, proportional among swap members that share one. A batched transfer
  // may deliver the SAME token to the SAME recipient as the swaps (e.g.
  // claimed USDC transferred out alongside DAI→USDC swaps paying the
  // destination directly) — its known amount is subtracted from the derived
  // total so it isn't double-counted as swap output.
  const swapAmounts = new Map<string, bigint>();
  const byTarget = new Map<string, TransactionStep[]>();
  const targetKey = (member: TransactionStep) =>
    `${member.outputToken.token.toLowerCase()}:${member.outputToken.walletAddress.toLowerCase()}`;
  for (const member of members) {
    if (member.type !== "swap") continue;
    byTarget.set(targetKey(member), [...(byTarget.get(targetKey(member)) ?? []), member]);
  }
  const transferredByTarget = new Map<string, bigint>();
  for (const member of members) {
    if (member.type !== "transfer") continue;
    const key = targetKey(member);
    const amount = transferAmount(member);
    transferredByTarget.set(key, (transferredByTarget.get(key) ?? 0n) + amount);
  }
  for (const [key, targetMembers] of byTarget) {
    const derived = deriveSwapOutputAmount(flatLogs, targetMembers[0].outputToken);
    const transferred = transferredByTarget.get(key) ?? 0n;
    const plannedSum = targetMembers.reduce((sum, member) => sum + member.outputToken.amount, 0n);
    // With real logs the derived total always CONTAINS the transferred amount
    // (both landed at the same recipient), so derived <= transferred can only
    // mean deriveSwapOutputAmount hit its no-logs fallback (quoted amount of
    // one member) — attribute the planned outputs instead of clamping to 0.
    const total = derived > transferred ? derived - transferred : plannedSum;
    let assigned = 0n;
    targetMembers.forEach((member, index) => {
      const share =
        index === targetMembers.length - 1
          ? total - assigned
          : plannedSum > 0n
            ? (total * member.outputToken.amount) / plannedSum
            : 0n;
      assigned += share;
      swapAmounts.set(member.id, share);
    });
  }

  return members.map((member) => {
    const amount =
      member.type === "swap" ? (swapAmounts.get(member.id) ?? member.outputToken.amount) : transferAmount(member);
    return {
      stepId: member.id,
      status: "success" as const,
      chainId: member.chainId,
      actualOutput: { ...member.outputToken, amount, provenance: member.id },
      transactionHash,
    };
  });
}

/**
 * Builds the smart-account-path hooks for one step (see also
 * {@link buildStepSendHooks}): mid-step bundle persistence goes through
 * `state.metadata.smart.bundles[batchId]` and is pushed out immediately via
 * `onInterimState` — the bundle id surviving a tab close is the entire
 * reconcile story for wallet-scoped EIP-5792 ids. Each deposit of a gas
 * top-up (`item`) has its own record.
 */
function buildSmartStepHooks(
  step: TransactionStep,
  state: ConsolidationState,
  opts?: ExecuteOptions,
  item?: number,
  gasDepositWei?: bigint,
): SmartStepHooks {
  const batchId = bundleKey(step, item);
  const stepIds = state.plan
    .filter((planStep) => step.execution && planStep.execution?.batchId === step.execution.batchId)
    .map((planStep) => planStep.id);

  return {
    getBundle: () => state.metadata?.smart?.bundles?.[batchId],
    persistBundle: (bundle: SendCallsBundleRecord) => {
      if (gasDepositWei !== undefined) bundle = { ...bundle, gasDepositWei };
      const record = bundle.status === "failed" ? { ...bundle, proven: true } : bundle;
      state.metadata = {
        ...state.metadata,
        smart: { bundles: { ...state.metadata?.smart?.bundles, [batchId]: record } },
      };
      // The id takes over from the attempt, in the same save.
      for (const planStep of state.plan) {
        if (planStep.id === step.id || stepIds.includes(planStep.id)) planStep.attempt = undefined;
      }
      opts?.onInterimState?.(structuredClone(state));
      // It stays in the list until its step is stored as done: until then nothing else tells that after a reload.
      const ids = openSends().filter((send) => send.runId === state.id && send.bundleId === bundle.id && !send.hasMore);
      if (bundle.status === "confirmed" && ids.length > 0) {
        updateSends(
          ids.map(({ id }) => id),
          (send) => ({ ...send, confirmed: send.confirmed ?? {} }), // onConfirmed adds its block
        );
      }
    },
    onProgress: (event) =>
      opts?.onStepProgress?.({
        kind: "smart",
        stepId: step.id,
        stepIds: stepIds.length > 0 ? stepIds : [step.id],
        ...event,
      }),
  };
}

/**
 * Builds the account-kind router hooks for one step: Safe proposal
 * persistence goes through `state.metadata.safe.proposals[batchId]` (mutating
 * the executor's working state — the generator is suspended awaiting this
 * step, so there's a single writer) and is pushed out immediately via
 * `onInterimState` so a pending proposal survives a tab close. Quote-bearing
 * Safe steps also get `rebuildCalls` so a proposal that went stale during a
 * long co-signer wait can be replaced with freshly-quoted calldata (smart
 * bundles quote-and-send immediately — no stale-proposal problem).
 */
function buildStepSendHooks(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
  callKeys?: () => string[] | undefined,
  counted?: () => Hex[],
): StepSendHooks {
  const batchId = step.execution?.batchId ?? step.id;
  const stepIds = state.plan
    .filter((planStep) => step.execution && planStep.execution?.batchId === step.execution.batchId)
    .map((planStep) => planStep.id);

  const safe: SafeStepHooks = {
    getProposal: () => state.metadata?.safe?.proposals?.[batchId],
    ...safeExecutionHooks(step, state),
    persistProposal: (record: SafeProposalRecord) => {
      state.metadata = {
        ...state.metadata,
        safe: { proposals: { ...state.metadata?.safe?.proposals, [batchId]: record } },
      };
      return opts?.onInterimState?.(structuredClone(state));
    },
    removeProposal: () => {
      const { [batchId]: _, ...proposals } = state.metadata?.safe?.proposals ?? {};
      state.metadata = { ...state.metadata, safe: { proposals } };
      opts?.onInterimState?.(structuredClone(state));
    },
    onProgress: (event) =>
      opts?.onStepProgress?.({
        kind: "safe",
        stepId: step.id,
        stepIds: stepIds.length > 0 ? stepIds : [step.id],
        ...event,
      }),
    ...(step.type === "swap" ? { rebuildCalls: () => rebuildSwaps([step], state) } : {}),
    // Route steps rebuild from scratch: Settler guard, fresh search (with the
    // drift check), calldata and delivery simulation. `step` is the object the
    // route case mutates, so the rebuild starts from what was last sent.
    ...(step.type === "route"
      ? {
          rebuildCalls: async () => {
            const data = step.route;
            if (!data) throw new Error(`Route step ${step.id} has no route data`);
            try {
              await prepareRouteForExecution(step, data, true);
            } finally {
              await carryOn(step, state); // also when the price fell too far
            }
            const sender = step.inputTokens[0].walletAddress;
            const { calls, minOutput } = await buildRouteCalls(step, sender);
            await simulateRouteDelivery(step, sender, calls, minOutput);
            return calls;
          },
        }
      : {}),
  };

  const gate = buildGate(step, state, walletClient, opts, { callKeys, counted });
  return { safe, smart: buildSmartStepHooks(step, state, opts), gate };
}

/** The gate that everything goes through that this step asks a wallet or the Safe service. */
const buildGate = (
  step: TransactionStep,
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
  more: Pick<StepGateOptions, "item" | "callKeys" | "counted" | "assertReady"> = {},
): SendGate =>
  stepGate(step, state, {
    ...more,
    walletClient,
    save: () => opts?.onInterimState?.(structuredClone(state)),
    onWait: (chainId) => opts?.onStepProgress?.({ kind: "settling", stepId: step.id, chainId }),
  });

async function executeStep(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient: WalletClient<HttpTransport, Chain, Account>,
  opts?: ExecuteOptions,
  submitted = false,
): Promise<StepResult> {
  // Account-kind router: calls from the step's Safe execute as one Safe
  // transaction (batched, proposed, co-signed as needed); calls from an
  // ERC-4337 smart wallet go out as EIP-5792 bundles; every other sender
  // takes the untouched EOA path. Plain-EOA steps never diverge from the
  // pre-Safe behavior.
  let keys: string[] | undefined;
  // Hashes of this step that are known to be confirmed. What is sent now comes after those.
  const counted: Hex[] = [];
  const hooks = buildStepSendHooks(
    step,
    state,
    walletClient,
    opts,
    () => keys,
    () => counted,
  );
  const sendStepCalls = prepareStepSendCalls(walletClient, step, state, hooks);
  // A normal wallet's retry goes on after the calls that already paid. Safes
  // send everything at once, and smart wallets keep their place in the bundle record.
  const viaAccount =
    step.execution !== undefined ||
    isSmartAccount(toAccountsMap(state.accounts), attemptSender(step, state, walletClient.account.address));
  const paidCalls = viaAccount ? [] : await confirmedCalls(step, step.retryHints);
  counted.push(...paidCalls.map(({ hash }) => hash));
  const keysBefore = step.attempt?.callKeys;
  const sendCalls: SendCallsFn = (txId, chainId, from, calls, mode, retryHints) => {
    if (step.bridgeFeeMode === "batch" && (step.type === "bridge" || step.type === "gnosis-bridge")) {
      const { fee } = bridgeAmounts(step.inputTokens, step.bridgeFeeMode);
      if (fee > 0n) {
        if (!step.execution || (step.execution.via === "smart" && !step.execution.atomic) || !calls.length) {
          throw new Error("The bridge fee requires an atomic wallet batch");
        }
        calls = [feeTransfer(step.inputTokens[0].token, fee), ...calls];
        mode = "atomic-batch";
      }
    }
    keys = callKeys(calls, step.inputTokens);
    const start = indexAfterPaid(
      keys,
      paidCalls.map(({ key }) => key),
      keysBefore,
    );
    if (start === null) {
      const error = new SendUncertainError(`Can't tell which calls of step ${step.id} still have to be sent`);
      throw Object.assign(error, { isPartUnknown: true });
    }
    return sendStepCalls(txId, chainId, from, start > 0 ? calls.slice(start) : calls, mode, retryHints);
  };

  switch (step.type) {
    case "swap": {
      // Filter out tokens with zero amounts
      let nonZeroTokens = filterZeroAmounts(step.inputTokens, step.id, "swap");

      // Re-adjust native token amount at execution time if needed (gas prices may
      // have moved since planning). We mutate the step in place so downstream
      // recalculatePlan() sees the adjusted inputs.
      const adjustedTokens = await adjustNativeTokenForGas(nonZeroTokens, step, state);
      if (adjustedTokens !== nonZeroTokens) {
        nonZeroTokens = adjustedTokens;
        step.inputTokens = adjustedTokens;
      }

      // Preflight: confirm the wallet actually holds what we're about to swap,
      // including the post-adjustment native amount.
      if (!submitted) await validateInputBalances(step, state);
      // Made anew although it was submitted: the price wasn't looked at before this.
      else if (step.execution?.via === "safe") await requoteSwaps([step], state);

      // Execute swap using Delora with non-zero tokens
      const { amount: actualAmount, transactionHash } = await executeDeloraSwap(
        swapTerms(step, nonZeroTokens),
        step.outputToken,
        sendCalls,
        step.retryHints,
      );

      const actualOutput: TokenAmount = {
        ...step.outputToken,
        amount: actualAmount,
        provenance: step.id,
      };

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput,
        transactionHash,
      };
    }

    case "route": {
      const data = step.route;
      if (!data) throw new Error(`Route step ${step.id} has no route data`);

      // Reserve native gas out of a native input, like swaps (a smaller input
      // then forces a re-search below).
      const nonZeroTokens = filterZeroAmounts(step.inputTokens, step.id, "route");
      const adjustedTokens = await adjustNativeTokenForGas(nonZeroTokens, step, state);
      if (adjustedTokens !== nonZeroTokens || nonZeroTokens.length !== step.inputTokens.length) {
        step.inputTokens = adjustedTokens;
      }

      await prepareRouteForExecution(step, data);
      const sender = step.inputTokens[0].walletAddress;
      const { calls, minOutput } = await buildRouteCalls(step, sender);
      await simulateRouteDelivery(step, sender, calls, minOutput);
      // allowance-holder: approve then exec, one transaction each (EOA or
      // non-atomic smart wallet). atomic: transfers into Settler and execute
      // as ONE Safe transaction or atomic smart-wallet bundle, never split.
      const mode = step.route?.mode === "atomic" ? "atomic-batch" : "atomic-steps";
      const [transactionHash, logs] = await sendCalls("route", step.chainId, sender, calls, mode, step.retryHints);

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        // For burns this is the tx that emitted DepositForBurn (the bundle's
        // tx for Safe/smart batches), which the attestation step reads.
        transactionHash,
        actualOutput: {
          ...step.outputToken,
          amount: await routeOutputAmount(step, step.route ?? data, logs.flat() as unknown as Log[]),
          provenance: step.id,
        },
      };
    }

    case "bridge": {
      // Validate all input tokens are homogeneous before combining
      if (step.inputTokens.length > 1) {
        const firstToken = step.inputTokens[0];
        for (let i = 1; i < step.inputTokens.length; i++) {
          const token = step.inputTokens[i];
          if (
            token.token !== firstToken.token ||
            token.chainId !== firstToken.chainId ||
            token.walletAddress !== firstToken.walletAddress
          ) {
            throw new Error(
              `Cannot combine heterogeneous input tokens for bridge step ${step.id}: ` +
                `token[0]={token: ${firstToken.token}, chainId: ${firstToken.chainId}, wallet: ${firstToken.walletAddress}} vs ` +
                `token[${i}]={token: ${token.token}, chainId: ${token.chainId}, wallet: ${token.walletAddress}}`,
            );
          }
        }
      }

      // Filter out tokens with zero amounts
      const nonZeroTokens = filterZeroAmounts(step.inputTokens, step.id, "bridge");

      const { fee, deposit } = bridgeAmounts(nonZeroTokens, step.bridgeFeeMode);
      const combinedInput = { ...nonZeroTokens[0], amount: deposit };

      if (!submitted) await validateInputBalances(step, state);

      const burnTx =
        step.bridgeFeeMode === "settler" && fee > 0n
          ? await executeSettlerBurn(
              { ...combinedInput, amount: deposit + fee },
              step.outputToken,
              fee,
              sendCalls,
              step.retryHints,
            )
          : (await executeCCTPBurn(combinedInput, step.outputToken, sendCalls, "fast", step.retryHints))[0];

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: {
          ...step.outputToken,
          provenance: step.id, // When bridge is successful, the amount of all dependent steps will update
        },
        transactionHash: burnTx,
      };
    }

    case "attestation": {
      // Collect transaction hashes from successful bridge steps using input token provenance
      const bridgeStepIds = getProvenanceSteps(step);
      const bridgeTxs = Array.from(bridgeStepIds)
        .map((stepId) => {
          const depResult = state.results[stepId];
          if (!depResult?.transactionHash) return null;
          return [depResult.transactionHash, depResult.chainId] as [string, number];
        })
        .filter((tx): tx is [string, number] => tx !== null);

      if (bridgeTxs.length === 0) {
        throw new Error("No bridge transactions found for attestation");
      }

      // Retrieve attestations, surfacing "X of N received" progress
      const attestations = await retrieveAttestations(bridgeTxs, undefined, (received, total) =>
        opts?.onStepProgress?.({ kind: "attestation", stepId: step.id, received, total }),
      );

      // Calculate actual bridged amount from attestations
      const actualAmount = attestations.reduce(
        (sum, attestation) =>
          sum +
          BigInt(attestation.decodedMessage.decodedMessageBody.amount) -
          BigInt(attestation.decodedMessage.decodedMessageBody.feeExecuted),
        0n,
      );

      const actualOutput: TokenAmount = {
        ...step.outputToken,
        amount: actualAmount,
        provenance: step.id, // When attestation is successful, the amount of all dependent steps will update
      };

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput,
        metadataPatch: { attestations },
      };
    }

    case "claim": {
      // Get attestations from previous attestation step
      const attestations = state.metadata?.attestations;
      if (!attestations || attestations.length === 0) {
        throw new Error("No attestations found for claim");
      }

      // Execute CCTP mint. When the recipient is a Safe, the owner EOA
      // submits it directly — receiveMessage is permissionless and the mint
      // credits `mintRecipient` regardless of the sender, so co-signers are
      // never bothered for claims.
      const mintSender = isSafeWallet(state, step.outputToken.walletAddress) ? walletClient.account.address : undefined;
      const [mintTx] = await executeCCTPMint(attestations, step.outputToken, sendCalls, step.retryHints, mintSender);

      // Calculate actual amount from attestations
      const actualAmount = attestations.reduce(
        (sum, attestation) =>
          sum +
          BigInt(attestation.decodedMessage.decodedMessageBody.amount) -
          BigInt(attestation.decodedMessage.decodedMessageBody.feeExecuted),
        0n,
      );

      const actualOutput: TokenAmount = {
        ...step.outputToken,
        amount: actualAmount,
        provenance: step.id, // When claim is successful, the amount of all dependent steps will update
      };

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput,
        transactionHash: mintTx,
      };
    }

    case "transfer": {
      // Execute simple token transfer
      if (step.inputTokens.length === 0) {
        throw new Error("Transfer step must have at least one input token");
      }

      // Validate all inputs match the output token (same token address, chain)
      // Only the wallet address should differ
      for (const token of step.inputTokens) {
        if (token.token !== step.outputToken.token) {
          throw new Error("All transfer input tokens must be the same token address as output");
        }
        if (token.chainId !== step.outputToken.chainId) {
          throw new Error("Transfer source and destination must be on the same chain");
        }
      }

      // All inputs must come from the same source wallet
      const sourceWallet = step.inputTokens[0].walletAddress;
      for (const token of step.inputTokens) {
        if (token.walletAddress !== sourceWallet) {
          throw new Error("All transfer input tokens must be from the same wallet");
        }
      }

      // Re-fit a max native amount to the live balance and current gas price.
      // The planned amount was capped against planning-time fees, which by now
      // (after earlier steps and waits) can be stale enough that the node
      // rejects value + gasLimit × maxFeePerGas. Same policy as swap steps.
      // Never for the payment: its amount is fixed, and it pauses when the fee doesn't fit.
      if (step.exactAmount === undefined) {
        const adjustedTransferTokens = await adjustNativeTokenForGas(
          step.inputTokens as [TokenAmount, ...TokenAmount[]],
          step,
          state,
        );
        if (adjustedTransferTokens !== step.inputTokens) {
          step.inputTokens = adjustedTransferTokens;
        }
      }

      if (!submitted) await validateInputBalances(step, state);

      // The payment's fixed amount, otherwise everything the step takes in.
      const totalAmount = transferAmount(step);

      // Build transfer call - handle native tokens (ETH) specially
      const calls: Call[] = [];
      if (isAddressEqual(step.outputToken.token, zeroAddress)) {
        // Native token (ETH) - simple value transfer
        calls.push({
          to: step.outputToken.walletAddress,
          data: "0x",
          value: totalAmount,
        });
      } else {
        // ERC20 token - encode transfer function call
        calls.push({
          to: step.outputToken.token,
          data: encodeFunctionData({
            abi: parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]),
            args: [step.outputToken.walletAddress, totalAmount],
          }),
        });
      }

      // Execute transfer
      const [transactionHash] = await sendCalls(
        "transfer",
        step.chainId,
        sourceWallet,
        calls,
        undefined,
        step.retryHints,
      );

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: {
          ...step.outputToken,
          amount: totalAmount,
          provenance: step.id, // When transfer is successful, the amount of all dependent steps will update
        },
        transactionHash,
      };
    }

    case "gas-topup": {
      const destinations = step.gasTopUpDestinations;
      if (!destinations || destinations.length === 0) {
        throw new Error("Gas top-up step has no destinations");
      }

      const sourceAddress = step.inputTokens[0].walletAddress;
      const sourceChainId = step.chainId;
      const sourceChain = chains[sourceChainId as keyof typeof chains] as Chain;

      // A smart-wallet source must send through the account-kind router
      // (EIP-5792 bundles): a raw eth_sendTransaction to a 4337 wallet may
      // return a userOp hash that no receipt wait ever resolves. In an
      // all-smart plan the smart account is the only possible refuel source,
      // so this is required, not cosmetic.
      const sourceIsSmart = isSmartAccount(toAccountsMap(state.accounts), sourceAddress);

      // What an earlier try already paid is kept, with its refuel record, and only the rest is sent.
      const order = depositOrder(step);
      const paid =
        order.length === 1 ? new Map<number, Hex | undefined>() : await paidDeposits(step, state, step.retryHints);

      const txClient = walletClient;
      try {
        await txClient.switchChain({ id: sourceChainId });
      } catch {
        await txClient.addChain({ chain: sourceChain });
      }

      // Each funding step has its own deposits: what the others sent stays in the run's record.
      const othersRefuels = (state.metadata?.gasRefuels ?? []).filter(({ stepId }) => stepId && stepId !== step.id);
      const funding = step.gasFunding ? await refreshFunding(step, state) : undefined;
      if (funding?.deficitWei === 0n) {
        return {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          actualOutput: { ...step.outputToken, amount: 0n, provenance: step.id },
          metadataPatch: { gasRefuels: othersRefuels },
        };
      }
      const gasRefuels: GasRefuelRecord[] = [];
      for (const [item, hash] of paid) {
        // Saved with the hash or bundle id. A same-chain deposit has none, nor
        // does a smart wallet's from a version that didn't save it: then
        // there is no balance from before to compare with, so it isn't waited for.
        const saved =
          state.metadata?.gasRefuels?.find((refuel) => refuel.txHash === hash) ??
          state.metadata?.gasRefuels?.find(
            (refuel) =>
              refuel.toChainId === order[item].chainId && isAddressEqual(refuel.toAddress, order[item].address),
          );
        if (saved) gasRefuels.push({ ...saved, txHash: hash ?? saved.txHash });
      }
      // Older plans approved only the aggregate. Deduct confirmed calls before
      // quoting anything else. An unknown prior spend leaves no usable approval.
      let remaining = step.inputTokens[0].amount;
      for (const [item, hash] of paid) {
        const dest = order[item];
        let cost =
          dest.chainId === sourceChainId
            ? dest.amountWei
            : gasRefuels.find((r) => r.toChainId === dest.chainId && isAddressEqual(r.toAddress, dest.address))
                ?.depositWei;
        // The wallet never gave its hash when it said "nonce too low", so nothing was saved with it. The transaction
        // itself says what it paid, unless something wrapped it.
        if (cost === undefined && hash && !sourceIsSmart) {
          const tx = await retryOnRateLimit(() => getPublicClient(sourceChainId).getTransaction({ hash }));
          if (tx.from && isAddressEqual(tx.from, sourceAddress)) cost = String(tx.value);
        }
        if (typeof cost !== "string" || !/^[1-9]\d{0,77}$/.test(cost) || BigInt(cost) > remaining) {
          remaining = 0n;
          break;
        }
        remaining -= BigInt(cost);
      }
      // The saved nonce belongs to the deposit that was asked for last.
      const hintedItem = step.attempt?.item ?? order.findIndex((_, item) => !paid.has(item));
      let totalValue = 0n;
      let firstTxHash: Hex | undefined = paid.values().next().value;

      // The refuel record is saved together with the hash (or bundle id), so a
      // resumed run knows what to wait for.
      const keepRefuel = (refuel: GasRefuelRecord) => {
        state.metadata = { ...state.metadata, gasRefuels: [...othersRefuels, ...gasRefuels, refuel] };
      };
      const send = async (
        item: number,
        call: { to: Address; data: Hex; value: bigint },
        refuel?: Omit<GasRefuelRecord, "txHash">,
        expiresAtMs?: number,
      ): Promise<void> => {
        const isFinalCall = item === order.length - 1;
        const retryHints = item === hintedItem ? step.retryHints : undefined;
        const gate = buildGate(step, state, walletClient, opts, {
          item: order.length > 1 ? item : undefined,
          counted: () => [...paid.values()].filter((hash) => hash !== undefined),
          assertReady: () => {
            if (expiresAtMs !== undefined && expiresAtMs <= Date.now())
              throw new GasFundingRequired(order[item], funding?.deficitWei ?? BigInt(order[item].amountWei));
          },
        });
        totalValue += call.value;

        let hash: Hex;
        if (sourceIsSmart) {
          const before = state.metadata?.gasRefuels;
          if (refuel) keepRefuel({ ...refuel, txHash: "" });
          try {
            // Smart wallets estimate their own wrapper, so the reserve is checked here, after the quote.
            if (funding && (await getNativeBalance(sourceChain, sourceAddress)) < funding.reservedWei + call.value)
              throw new GasFundingRequired(order[item], funding.deficitWei);
            const smart = buildSmartStepHooks(step, state, opts, item, call.value);
            const sendDeposit = prepareStepSendCalls(walletClient, step, state, { ...hooks, smart, gate });
            hash = (await sendDeposit("gas-topup", sourceChainId, sourceAddress, [call]))[0] as Hex;
          } catch (error) {
            const accepted =
              error instanceof SendUncertainError || (error instanceof SendCallsError && error.bundleId !== undefined);
            if (refuel && !accepted) state.metadata = { ...state.metadata, gasRefuels: before };
            throw error;
          }
        } else {
          const sent = await estimateAndSendTransaction(
            txClient,
            {
              ...gate,
              onSent: (sent) => {
                if (refuel) keepRefuel({ ...refuel, txHash: sent.hash });
                gate.onSent?.({ ...sent, gasDepositWei: call.value });
              },
            },
            { account: sourceAddress, ...call, chain: sourceChain },
            {
              ownHints: retryHints,
              isFinalCall,
              checkCost: funding
                ? (cost, balance) => {
                    if (
                      cost === undefined ||
                      balance === undefined ||
                      cost > funding.sendBudgetWei ||
                      cost + funding.protectedWei > balance
                    )
                      throw new GasFundingRequired(order[item], funding.deficitWei);
                  }
                : undefined,
            },
          );
          const { receipt, hash: mined } = await waitAndCheck(
            sent.hash,
            (onReplaced) => waitForTransactionReceipt(txClient, { hash: sent.hash, onReplaced }),
            {
              ...gate,
              onReplaced: (replaced) => {
                if (refuel && replaced.mined) keepRefuel({ ...refuel, txHash: replaced.mined });
                gate.onReplaced?.(replaced);
              },
            },
          );
          hash = mined;
          if (receipt.status !== "success") {
            throw new Error("Gas top-up transaction reverted");
          }
        }

        firstTxHash ??= hash;
        if (refuel) {
          gasRefuels.push({ ...refuel, txHash: hash });
          state.metadata = { ...state.metadata, gasRefuels: [...othersRefuels, ...gasRefuels] };
        }
      };

      // Send each deposit individually so the delivery wait can track them per
      // destination. Same-chain destinations get a simple native transfer.
      for (const [item, dest] of order.entries()) {
        if (paid.has(item)) continue;
        const target = funding?.deficitWei ?? BigInt(dest.amountWei);
        const limit = funding?.availableWei ?? remaining;
        if (!funding && remaining <= 0n && paid.size > 0) {
          await assertLegacyFunded(dest, state);
          continue;
        }
        if (dest.chainId === sourceChainId) {
          if (target > limit) throw new GasFundingRequired(dest, target);
          await send(item, { to: dest.address, data: "0x", value: target });
          remaining -= target;
          continue;
        }
        const baseline = funding
          ? funding.requiredBalanceWei - target
          : await getNativeBalance(
              chains[dest.chainId as keyof typeof chains],
              dest.address,
              transports?.[dest.chainId as keyof typeof transports],
            );
        const quote = await getGasRefuelQuote(sourceChainId, dest.chainId, target, sourceAddress, dest.address, {
          maxDepositWei: limit,
          fallback: true,
        }).catch((error) => {
          if (!funding) throw error;
          throw new GasFundingRequired(dest, target);
        });
        if (
          quote.tx.value <= 0n ||
          quote.tx.value > limit ||
          quote.tx.value !== quote.depositWei ||
          (funding &&
            (quote.fromChainId !== sourceChainId ||
              quote.toChainId !== dest.chainId ||
              quote.expectedWei < target ||
              quote.expiresAtMs === undefined ||
              quote.expiresAtMs <= Date.now()))
        )
          throw new GasFundingRequired(dest, target);
        await send(
          item,
          quote.tx,
          {
            provider: quote.provider,
            fromChainId: sourceChainId,
            toChainId: dest.chainId,
            toAddress: dest.address,
            baselineWei: String(baseline),
            depositWei: String(quote.depositWei),
            minDeliveredWei: String(funding ? target : quote.minDeliveredWei),
            ...(funding ? { stepId: step.id, requiredBalanceWei: String(funding.requiredBalanceWei) } : {}),
          },
          quote.expiresAtMs,
        );
        remaining -= quote.depositWei;
      }

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: {
          ...step.outputToken,
          // What earlier deposits cost isn't saved, so then the planned total stands.
          amount: paid.size > 0 ? step.outputToken.amount : totalValue,
          provenance: step.id,
        },
        transactionHash: firstTxHash as Hex,
        metadataPatch: { gasRefuels: [...othersRefuels, ...gasRefuels] },
      };
    }

    case "shield": {
      // Deposit the consolidated ERC20 into Railgun for the 0zk recipient.
      const railgunAddress = step.railgunAddress ?? state.destinationToken.railgunAddress;
      if (!railgunAddress) {
        throw new Error("Shield step is missing the Railgun (0zk) destination address");
      }

      const nonZeroTokens = filterZeroAmounts(step.inputTokens, step.id, "shield");

      // All inputs must be the same ERC20 held by the same wallet on this chain.
      const first = nonZeroTokens[0];
      for (const token of nonZeroTokens) {
        if (
          !isAddressEqual(token.token, first.token) ||
          token.chainId !== first.chainId ||
          !isAddressEqual(token.walletAddress, first.walletAddress)
        ) {
          throw new Error(`Cannot combine heterogeneous input tokens for shield step ${step.id}`);
        }
      }
      if (isAddressEqual(first.token, zeroAddress)) {
        throw new Error("Native coins cannot be shielded into Railgun");
      }

      if (!submitted) await validateInputBalances(step, state);

      const totalAmount = nonZeroTokens.reduce((sum, t) => sum + t.amount, 0n);
      const combinedInput = { ...first, amount: totalAmount };

      // Lazy import keeps the shield crypto (noble/poseidon) out of the main chunk.
      const { deriveShieldPrivateKey, executeRailgunShield, randomShieldPrivateKey } = await import("./railgun-shield");
      // The shield private key is an ephemeral ENCRYPTION key (its public
      // half travels with the note), so it need not come from the wallet
      // holding the funds. EOAs keep the Railgun SDK convention (sign as the
      // depositor — re-derivable sender history); a Safe's key derives from
      // the connected owner EOA's signature (the Safe still sends the tx);
      // smart wallets get a random key (no session EOA; 4337 personal_sign is
      // non-deterministic for passkeys and would cost an extra popup).
      const depositorKind = accountFor(toAccountsMap(state.accounts), first.walletAddress).kind;
      const shieldPrivateKey =
        depositorKind === "smart"
          ? randomShieldPrivateKey()
          : await deriveShieldPrivateKey(
              walletClient,
              depositorKind === "safe" ? walletClient.account.address : first.walletAddress,
            );
      const [transactionHash, shieldedAmount] = await executeRailgunShield(
        combinedInput,
        railgunAddress,
        shieldPrivateKey,
        sendCalls,
        step.retryHints,
      );

      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: {
          ...step.outputToken,
          amount: shieldedAmount,
          provenance: step.id,
        },
        transactionHash,
      };
    }

    case "gnosis-bridge": {
      // Validate all input tokens are homogeneous before combining (same
      // token/chain/wallet — mirrors the CCTP bridge case).
      const first = step.inputTokens[0];
      for (const token of step.inputTokens) {
        if (
          !isAddressEqual(token.token, first.token) ||
          token.chainId !== first.chainId ||
          !isAddressEqual(token.walletAddress, first.walletAddress)
        ) {
          throw new Error(`Cannot combine heterogeneous input tokens for gnosis-bridge step ${step.id}`);
        }
      }

      const nonZeroTokens = filterZeroAmounts(step.inputTokens, step.id, "gnosis-bridge");
      const { deposit: totalAmount } = bridgeAmounts(nonZeroTokens, step.bridgeFeeMode);
      const combinedInput = { ...nonZeroTokens[0], amount: totalAmount };

      if (!submitted) await validateInputBalances(step, state);

      if (step.chainId === gnosis.id) {
        // Egress: relay the token into the home Omnibridge (USDC.e is first
        // unwrapped through the transmuter).
        const [bridgeTx] = await executeOmnibridgeBurn(combinedInput, step.outputToken, sendCalls, step.retryHints);
        return {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          actualOutput: { ...step.outputToken, amount: totalAmount, provenance: step.id },
          transactionHash: bridgeTx,
        };
      }

      // Ingress: deposit the mainnet token into the foreign Omnibridge (USDC
      // routes through the transmuter); persist the delivery record (with
      // pre-deposit baseline) for the wait step.
      const [depositTx, delivery] = await executeOmnibridgeDeposit(
        combinedInput,
        step.outputToken,
        sendCalls,
        step.retryHints,
        (units) => {
          step.deliveryBaseline = units.toString();
        },
      );
      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: { ...step.outputToken, amount: totalAmount, provenance: step.id },
        transactionHash: depositTx,
        metadataPatch: {
          omnibridge: {
            ...state.metadata?.omnibridge,
            deliveries: [...(state.metadata?.omnibridge?.deliveries ?? []), delivery],
          },
        },
      };
    }

    case "gnosis-wait": {
      if (step.chainId === mainnet.id) {
        // Egress: wait for the home AMB validators to sign the bridge
        // messages, then persist the signed claims for the gnosis-claim step.
        const bridgeStepIds = getProvenanceSteps(step);
        const bridgeTxs = Array.from(bridgeStepIds)
          .map((stepId) => state.results[stepId]?.transactionHash)
          .filter((tx): tx is string => !!tx);

        if (bridgeTxs.length === 0) {
          throw new Error("No Omnibridge transactions found for signature collection");
        }

        const claims = await retrieveOmnibridgeClaims(bridgeTxs, undefined, (ready, total) =>
          opts?.onStepProgress?.({ kind: "omnibridge", stepId: step.id, direction: "exit", ready, total }),
        );

        const actualAmount = claims.reduce((sum, claim) => sum + BigInt(claim.amount), 0n);
        return {
          stepId: step.id,
          status: "success",
          chainId: step.chainId,
          actualOutput: { ...step.outputToken, amount: actualAmount, provenance: step.id },
          metadataPatch: { omnibridge: { ...state.metadata?.omnibridge, claims } },
        };
      }

      // Ingress: watch each receiver's bridged-token balance on Gnosis until
      // the validators mint the deposits (no claim transaction exists). The
      // deliveries bucket is shared by every ingress leg, so restrict to the
      // records produced by THIS step's own bridge transactions — a mixed
      // plan runs one wait per bridged token (USDC.e + the direct-route
      // token). An empty match falls back to the whole bucket so plans
      // reconciled without step results still complete.
      const allDeliveries = state.metadata?.omnibridge?.deliveries ?? [];
      const ownBridgeTxs = new Set(
        Array.from(getProvenanceSteps(step))
          .map((stepId) => state.results[stepId]?.transactionHash)
          .filter((tx): tx is string => !!tx),
      );
      const ownDeliveries = allDeliveries.filter((d) => ownBridgeTxs.has(d.txHash));
      const deliveries = ownDeliveries.length > 0 ? ownDeliveries : allDeliveries;
      if (deliveries.length === 0) {
        throw new Error("No Omnibridge deposits found to wait for");
      }

      await waitForOmnibridgeDelivery(deliveries, undefined, (ready, total) =>
        opts?.onStepProgress?.({ kind: "omnibridge", stepId: step.id, direction: "enter", ready, total }),
      );

      const deliveredAmount = deliveries.reduce((sum, d) => sum + BigInt(d.minDeliveredUnits), 0n);
      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: { ...step.outputToken, amount: deliveredAmount, provenance: step.id },
      };
    }

    case "gnosis-claim": {
      const claims = state.metadata?.omnibridge?.claims;
      if (!claims || claims.length === 0) {
        throw new Error("No Omnibridge claims found");
      }

      // executeSignatures on the mainnet AMB; already-relayed messages are
      // filtered inside, so retries are safe. Safe receivers get the claim
      // submitted by the owner EOA — it's permissionless, same as CCTP mint.
      const omniClaimSender = isSafeWallet(state, step.outputToken.walletAddress)
        ? walletClient.account.address
        : undefined;
      const [claimTx] = await executeOmnibridgeClaim(
        claims,
        step.outputToken,
        sendCalls,
        step.retryHints,
        omniClaimSender,
      );

      const actualAmount = claims.reduce((sum, claim) => sum + BigInt(claim.amount), 0n);
      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: { ...step.outputToken, amount: actualAmount, provenance: step.id },
        transactionHash: claimTx,
      };
    }

    case "gas-topup-wait": {
      const parent = state.plan.find((s) => s.id === step.inputTokens[0]?.provenance);
      const refuels = state.metadata?.gasRefuels?.filter((r) =>
        parent?.gasFunding ? r.stepId === parent.id : !r.stepId,
      );

      const report = (record: GasRefuelRecord, delivered: boolean) =>
        opts?.onStepProgress?.({
          kind: "refuel",
          stepId: step.id,
          txHash: record.txHash,
          fromChainId: record.fromChainId,
          toChainId: record.toChainId,
          delivered,
        });

      // A single record reaching its saved threshold doesn't establish that
      // all wallets can still pay at today's fee rate.
      await Promise.all(
        (refuels ?? []).map((r) =>
          waitForRefuelDelivery(r, undefined, undefined, (delivered) => {
            if (!delivered) report(r, false);
          }),
        ),
      );
      if (parent?.gasFunding) await assertFunded(parent);
      for (const record of refuels ?? []) report(record, true);
      return {
        stepId: step.id,
        status: "success",
        chainId: step.chainId,
        actualOutput: {
          ...step.outputToken,
          provenance: step.id,
        },
      };
    }

    default:
      throw new Error(`Unknown step type: ${step.type}`);
  }
}

/**
 * Get unique step IDs from input token provenance
 * @param step - Transaction step
 * @returns Set of step IDs that produced the input tokens
 */
function getProvenanceSteps(step: TransactionStep): Set<string> {
  return new Set(step.inputTokens.map((t) => t.provenance).filter((p): p is string => p !== undefined));
}

/**
 * Check if a step should be skipped due to failed dependencies (T015)
 *
 * A step is skipped only when EVERY one of its input tokens is unusable — i.e.
 * produced by a failed/skipped step. An input keeps the step alive when it has
 * no provenance (independently-held funds, e.g. USDC already on the chain) or
 * when its provenance step succeeded.
 *
 * This matters when a step combines dependent and independent inputs — e.g. a
 * bridge that carries both a swap's USDC output and USDC the wallet already
 * held. Skipping the swap must NOT skip the bridge; the bridge should still
 * move the independently-held USDC. {@link pruneUnusableInputs} then drops the
 * unusable inputs so the step only processes what actually exists.
 *
 * @param step - Transaction step
 * @param results - Map of step results
 * @returns True if step should be skipped
 */
export function shouldSkipStep(step: TransactionStep, results: Record<string, StepResult>): boolean {
  // The payment is never skipped by itself: with nothing gathered it pauses as short.
  if (step.exactAmount !== undefined) return false;
  // No provenance on any input → fully independent funds, never auto-skipped.
  if (getProvenanceSteps(step).size === 0) return false;

  return step.inputTokens.every((input) => {
    if (input.feePart && input.amount === 0n) return true;
    if (!input.provenance) return false; // independently-held funds remain usable
    const result = results[input.provenance];
    return result?.status === "failed" || result?.status === "skipped";
  });
}

/**
 * Drops input tokens produced by a failed/skipped step so a partially-fed step
 * executes on only the funds that actually exist. Returns the original step
 * when nothing is pruned (or when pruning would leave no inputs — that case is
 * already handled upstream by {@link shouldSkipStep}, which skips the step).
 */
function pruneUnusableInputs(step: TransactionStep, results: Record<string, StepResult>): TransactionStep {
  const usable = step.inputTokens.filter((input) => {
    if (input.feePart && input.amount === 0n) return false;
    if (!input.provenance) return true;
    const result = results[input.provenance];
    return result?.status !== "failed" && result?.status !== "skipped";
  });

  if (usable.length === step.inputTokens.length || usable.length === 0) return step;
  return { ...step, inputTokens: usable as [TokenAmount, ...TokenAmount[]], uncutOutput: step.outputToken.amount };
}

/**
 * Get skip reason for a step
 * Uses input token provenance to identify failed dependencies
 * @param step - Transaction step
 * @param results - Map of step results
 * @returns Skip reason message
 */
function getSkipReason(step: TransactionStep, results: Record<string, StepResult>): string {
  if (step.inputTokens.every((t) => t.feePart && !t.amount)) return "No funds remain in this part of the claim.";
  const provenanceSteps = getProvenanceSteps(step);

  const failedDeps = Array.from(provenanceSteps).filter((stepId) => {
    const depResult = results[stepId];
    return depResult?.status === "failed";
  });

  if (failedDeps.length > 0) {
    return `Depends on failed step ${failedDeps[0]}`;
  }

  const skippedDeps = Array.from(provenanceSteps).filter((stepId) => {
    const depResult = results[stepId];
    return depResult?.status === "skipped";
  });

  if (skippedDeps.length > 0) {
    return `Depends on skipped step ${skippedDeps[0]}`;
  }

  // Note: This fallback should never be reached given current shouldSkipStep() logic,
  // but kept as defensive programming in case skip logic changes in the future
  return "Skipped";
}

/**
 * Calculate updated output for a step based on its type and updated inputs
 * @param step - Transaction step to calculate output for
 * @param updatedInputs - Updated input token amounts
 * @returns Updated output token amount
 */
async function calculateStepOutput(
  step: TransactionStep,
  updatedInputs: [TokenAmount, ...TokenAmount[]],
): Promise<TokenAmount> {
  switch (step.type) {
    case "swap":
      // Re-quote with ALL inputs for proportional adjustment
      try {
        const quoted = await getSwapQuote(swapTerms(step, updatedInputs), step.outputToken);
        return { ...quoted, provenance: step.id };
      } catch (_error) {
        return step.outputToken; // Keep original on failure
      }
    case "route":
      // Re-search with the updated inputs; keep the planned output on failure.
      // The routes themselves are re-searched again right before execution.
      try {
        const quote = await quoteRouteStep(step, updatedInputs);
        return quote ? { ...step.outputToken, amount: quote.output } : step.outputToken;
      } catch (_error) {
        return step.outputToken;
      }
    case "bridge": {
      const { fee, deposit } = bridgeAmounts(updatedInputs, step.bridgeFeeMode);
      if (!step.firstMoveFees) return { ...step.outputToken, amount: deposit };
      // Reuse the quoted Circle rate. The burn refreshes it before signing, and
      // the claim replaces this estimate with the attested amount.
      const prior = bridgeAmounts(step.inputTokens, step.bridgeFeeMode).deposit;
      const amount = prior > 0n ? (deposit * step.outputToken.amount) / prior : deposit;
      return { ...step.outputToken, amount, feeEligible: carried(updatedInputs, amount, fee > 0n) };
    }
    case "claim": {
      return { ...step.outputToken, amount: totalOf(updatedInputs), feeEligible: eligibleOf(updatedInputs) };
    }
    case "gnosis-bridge":
    case "gnosis-wait":
    case "gnosis-claim": {
      const { fee, deposit } = bridgeAmounts(updatedInputs, step.bridgeFeeMode);
      return { ...step.outputToken, amount: deposit, feeEligible: carried(updatedInputs, deposit, fee > 0n) };
    }
    case "transfer": {
      // Transfer outputs sum of all inputs; the payment always its fixed amount.
      const totalAmount = transferAmount({ ...step, inputTokens: updatedInputs });
      return {
        ...step.outputToken,
        amount: totalAmount,
      };
    }
    case "gas-topup": {
      // Gas top-up output mirrors the source-chain native deposit it consumed.
      const totalAmount = updatedInputs.reduce((sum, t) => sum + t.amount, 0n);
      return {
        ...step.outputToken,
        amount: totalAmount,
      };
    }
    case "shield": {
      // Shield outputs sum of inputs minus the 0.25% Railgun protocol fee.
      const totalAmount = updatedInputs.reduce((sum, t) => sum + t.amount, 0n);
      return {
        ...step.outputToken,
        amount: totalAmount - (totalAmount * RAILGUN_SHIELD_FEE_BPS) / BPS_DENOMINATOR,
      };
    }
    case "attestation":
    case "gas-topup-wait":
      // No amount change; these are wait/synchronization steps.
      return step.outputToken;

    default:
      return step.outputToken;
  }
}

/**
 * Recalculate plan after a step completes with actual amounts (T016)
 * Cascades changes through all dependent steps in the plan.
 * @param state - Consolidation state (mutated in place for working state)
 * @param completedStepIndex - Index of completed step
 * @param actualOutput - Actual output amount
 */
async function recalculatePlan(
  state: ConsolidationState,
  completedStepIndex: number,
  actualOutput: TokenAmount,
): Promise<{ plan: TransactionStep[] }> {
  const completedStep = state.plan[completedStepIndex];

  // Create a new plan array with updated steps
  const updatedPlan = [...state.plan];

  // Track which outputs have changed, starting with the completed step
  const changedOutputs = new Map<string, TokenAmount>();
  // Claims combine bridge messages. Match each Circle delivery to the source
  // burn in the same order used by retrieveAttestations, even after pruning.
  const inputs = completedStep.inputTokens;
  if (completedStep.type === "claim" && state.metadata?.attestations?.length === inputs.length) {
    actualOutput = {
      ...actualOutput,
      feeEligible: state.metadata.attestations.reduce((sum, attestation, i) => {
        const body = attestation.decodedMessage.decodedMessageBody;
        return sum + carried([inputs[i]], BigInt(body.amount) - BigInt(body.feeExecuted));
      }, 0n),
    };
  } else if (["claim", "gnosis-claim", "gnosis-wait", "bridge", "gnosis-bridge"].includes(completedStep.type)) {
    const { fee } = bridgeAmounts(inputs, completedStep.bridgeFeeMode);
    actualOutput = { ...actualOutput, feeEligible: carried(inputs, actualOutput.amount, fee > 0n) };
  }
  // Retain the same split in history and on resume as in the dependent steps.
  const result = state.results[completedStep.id];
  if (result?.actualOutput && actualOutput.feeEligible !== undefined) {
    result.actualOutput = actualOutput;
  }
  changedOutputs.set(completedStep.id, actualOutput);

  // Iterate through remaining steps in order
  for (let i = completedStepIndex + 1; i < updatedPlan.length; i++) {
    const step = updatedPlan[i];

    // Check if this step depends on any changed outputs using input token provenance
    const dependenciesChanged = step.inputTokens.some(
      (input) => input.provenance && changedOutputs.has(input.provenance),
    );

    if (!dependenciesChanged) {
      continue; // Skip, no updates needed
    }

    // Update inputs: check each token's provenance to see if it needs updating
    const updatedInputs = step.inputTokens.map((input) => {
      const sourceStepId = input.provenance;

      if (sourceStepId) {
        const changedOutput = changedOutputs.get(sourceStepId);
        if (changedOutput) {
          // Update amount but preserve other metadata including provenance
          return fromProducer(input, changedOutput);
        }
      }

      // No provenance or no change: keep input unchanged
      return input;
    }) as [TokenAmount, ...TokenAmount[]];

    // Recalculate output based on step type
    const newOutput = await calculateStepOutput(step, updatedInputs);

    // Update the step in the plan
    updatedPlan[i] = {
      ...step,
      inputTokens: updatedInputs,
      outputToken: newOutput,
    };

    // Track this change for downstream dependencies
    if (newOutput.amount !== step.outputToken.amount || newOutput.feeEligible !== step.outputToken.feeEligible) {
      changedOutputs.set(step.id, newOutput);
    }
  }

  return { plan: updatedPlan };
}

// ---------------------------------------------------------------------------
// Checking a payment the person says was sent
// ---------------------------------------------------------------------------

/** What is said when the chain can't tell whether a transaction paid. */
export const PAYMENT_UNCHECKED = "We couldn't check this transaction.";

export type PaymentCheck = { ok: true } | { ok: false; reason: string };

const USER_OPERATION_EVENT = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
const ENTRY_POINTS = [entryPoint06Address, entryPoint07Address, entryPoint08Address];

/** How far the browser's clock, which dated the run, may be ahead of the chain's. */
const CLOCK_TOLERANCE_MS = 5 * 60_000;

const sameHash = (a: string | undefined, b: Hex) => a?.toLowerCase() === b.toLowerCase();

/** The requests of a Safe, each with its versions, that other steps and runs had executed by `hash`. */
type OtherUse = { requests: Hex[][] } | "none" | "unknown";

/** Who else names `hash`. `unknown` when one of them isn't a request of a Safe that is known, so it can be all of it. */
function otherUses(record: ConsolidationState, steps: TransactionStep[], hash: Hex): OtherUse {
  const users = steps.filter((step) => savedHashes(record, [step]).some((saved) => sameHash(saved, hash)));
  if (users.length === 0) return "none";
  const requests = users.flatMap(({ execution }) => {
    const proposal = execution?.via === "safe" ? record.metadata?.safe?.proposals?.[execution.batchId] : undefined;
    return proposal ? [versionsOf(proposal)] : [];
  });
  return requests.length === users.length ? { requests } : "unknown";
}

/** Every hash a run saved for these steps: results, steps, attempts, bundles and Safe executions. */
function savedHashes(record: ConsolidationState, steps: TransactionStep[]): (string | undefined)[] {
  const ids = new Set(steps.map((step) => step.id));
  const batches = new Set(steps.map((step) => step.execution?.batchId ?? step.id));
  return [
    ...Object.values(record.results ?? {})
      .filter((result) => ids.has(result.stepId))
      .map((result) => result.transactionHash),
    ...steps.flatMap((step) => [
      step.transactionHash,
      ...[...(step.attempt?.sent ?? []), ...(step.attempt?.earlier ?? [])].map((entry) => entry.hash),
    ]),
    ...Object.entries(record.metadata?.smart?.bundles ?? {})
      .filter(([key]) => batches.has(key.split(":")[0]))
      .map(([, bundle]) => bundle.transactionHash),
    ...Object.entries(record.metadata?.safe?.proposals ?? {})
      .filter(([key]) => batches.has(key))
      .map(([, proposal]) => proposal.executedTxHash),
  ];
}

/** Whether another saved run names `hash` as one of its own transactions; null when the saved runs can't be read. */
function usedByAnotherRun(state: ConsolidationState, hash: Hex): OtherUse | null {
  if (!canReadRecords()) return null;
  return allUses(
    Object.values(getSnapshot()).map((record) => {
      if (record.id === state.id) return "none";
      // What was sent again keeps its earlier tries here: any of them may be what did it in that run.
      const tries = [record.payment, ...(Array.isArray(record.plan) ? record.plan : [])].flatMap((one) =>
        (one?.earlierTries ?? []).flatMap(({ hashes }) => hashes),
      );
      return tries.some((saved) => sameHash(saved, hash)) ? "unknown" : otherUses(record, record.plan, hash);
    }),
  );
}

function allUses(uses: OtherUse[]): OtherUse {
  if (uses.includes("unknown")) return "unknown";
  const requests = uses.flatMap((use) => (typeof use === "string" ? [] : use.requests));
  return requests.length > 0 ? { requests } : "none";
}

/** The logs without those of requests that count for something else. Null when one of those isn't there. */
function logsLeft(logs: Log[], safe: Address, requests: Hex[][]): Log[] | null {
  const executed = safeExecutionsIn(logs, safe).map(({ safeTxHash }) => safeTxHash);
  if (!requests.every((versions) => executed.some((one) => hasRequest(versions, one)))) return null;
  const theirs = new Set(requests.flatMap((versions) => logsOfRequest(logs, safe, versions)));
  return logs.filter((log) => !theirs.has(log));
}

/** Whether this run saved `hash` for one of its steps other than the payment. */
function usedByOtherStep(state: ConsolidationState, payment: TransactionStep, hash: Hex): OtherUse {
  const others = state.plan.filter((step) => step.id !== payment.id);
  // A payment batched with nothing shares no bundle or proposal with them.
  return otherUses(state, others, hash);
}

/** Whether the logs show the smart wallet or Safe `holder` itself running its calls, and only with success. */
function executedBy(kind: "smart" | "safe", holder: Address, logs: Log[]): boolean {
  if (kind === "safe") {
    const executions = safeExecutionsIn(logs, holder);
    return executions.length > 0 && executions.every((execution) => execution.success);
  }
  const operations = parseEventLogs({ abi: USER_OPERATION_EVENT, logs }).filter(
    (log) =>
      ENTRY_POINTS.some((entryPoint) => isAddressEqual(log.address, entryPoint)) &&
      isAddressEqual(log.args.sender, holder),
  );
  return operations.length > 0 && operations.every((log) => log.args.success);
}

const HANDLE_OPS = parseAbi([
  // EntryPoint v0.6
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, uint256 callGasLimit, uint256 verificationGasLimit, uint256 preVerificationGas, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)",
  // EntryPoint v0.7 and v0.8
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)",
]);
const ACCOUNT_CALLS = parseAbi([
  "function execute(address dest, uint256 value, bytes func)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
  "function executeBatch(address[] dest, uint256[] value, bytes[] func)",
]);
const EXEC_TRANSACTION = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
]);

type PlainCall = { to: Address; value: bigint; data: Hex; operation?: number };

/** The calls of a smart wallet's operation, from its callData; null when the account's format isn't known. */
function accountCalls(callData: Hex): PlainCall[] | null {
  try {
    const { functionName, args } = decodeFunctionData({ abi: ACCOUNT_CALLS, data: callData });
    if (functionName === "execute") return [{ to: args[0], value: args[1], data: args[2] }];
    if (args.length === 1) return args[0].map((call) => ({ to: call.target, value: call.value, data: call.data }));
    const [targets, values, data] = args;
    return targets.map((to, i) => ({ to, value: values[i] ?? 0n, data: data[i] ?? "0x" }));
  } catch {
    return null;
  }
}

/**
 * What the smart wallet or Safe `holder` itself asked for in this transaction, read from its calldata: the calls of
 * its user operations, or the Safe transaction. Null when the calldata can't be read that way.
 */
function callsOf(kind: "smart" | "safe", holder: Address, tx: { to: Address | null; input?: Hex }): PlainCall[] | null {
  if (!tx.to || !tx.input) return null;
  try {
    if (kind === "safe") {
      if (!isAddressEqual(tx.to, holder)) return null;
      const { args } = decodeFunctionData({ abi: EXEC_TRANSACTION, data: tx.input });
      return [{ to: args[0], value: args[1], data: args[2], operation: args[3] }];
    }
    if (!ENTRY_POINTS.some((entryPoint) => isAddressEqual(tx.to as Address, entryPoint))) return null;
    const { args } = decodeFunctionData({ abi: HANDLE_OPS, data: tx.input });
    const calls: PlainCall[] = [];
    for (const op of args[0].filter((op) => isAddressEqual(op.sender, holder))) {
      const inner = accountCalls(op.callData);
      if (!inner) return null;
      calls.push(...inner);
    }
    return calls;
  } catch {
    return null;
  }
}

/**
 * Whether `hash` is the payment of this run: a successful transaction, mined after the run was made, that moved
 * exactly the payment's amount of its token from the holding wallet to the recipient, and that no other step of this
 * run, nor another saved run, counts as its own. A native payment from a smart wallet or Safe goes through another
 * contract: then its calldata has to ask for exactly that payment, and the sender's own events show it succeeded.
 * Anything the RPC or the calldata can't answer gives {@link PAYMENT_UNCHECKED}.
 */
export async function checkPayment(state: ConsolidationState, hash: Hex): Promise<PaymentCheck> {
  const step = paymentStep(state);
  if (!step || step.exactAmount === undefined) return { ok: false, reason: "This run has no payment." };
  const usedHere = usedByOtherStep(state, step, hash);
  const isOwnStep: PaymentCheck = { ok: false, reason: "This transaction is one of this run's own steps." };
  if (usedHere === "unknown") return isOwnStep;
  const usedElsewhere = usedByAnotherRun(state, hash);
  if (usedElsewhere === null) return { ok: false, reason: PAYMENT_UNCHECKED };
  const isCounted: PaymentCheck = { ok: false, reason: "Another run already counts this transaction." };
  if (usedElsewhere === "unknown") return isCounted;
  const amount = step.exactAmount;
  const { token, walletAddress: recipient } = step.outputToken;
  const holder = step.inputTokens[0].walletAddress;
  const notIt: PaymentCheck = { ok: false, reason: "This transaction didn't send this payment." };
  const client = getPublicClient(step.chainId);
  try {
    const receipt = await retryOnRateLimit(() => client.getTransactionReceipt({ hash }));
    if (receipt.status !== "success") return { ok: false, reason: "This transaction failed." };
    const block = await retryOnRateLimit(() => client.getBlock({ blockNumber: receipt.blockNumber }));
    // The whole second of the block lies before the run was made, even if the browser's clock was ahead.
    if ((Number(block.timestamp) + 1) * 1000 + CLOCK_TOLERANCE_MS <= state.createdAt) {
      return { ok: false, reason: "This transaction is from before this payment." };
    }
    let logs = (receipt.logs ?? []) as Log[];
    // Executing requests of a Safe it can have done more than what those count it for.
    const others = allUses([usedHere, usedElsewhere]);
    if (typeof others !== "string") {
      const left = logsLeft(logs, holder, others.requests);
      if (!left || safeExecutionsIn(left, holder).length === 0) return usedHere === "none" ? isCounted : isOwnStep;
      logs = left;
    }

    if (!isAddressEqual(token, zeroAddress)) {
      const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs });
      const pays = transfers.some(
        ({ address, args }) =>
          isAddressEqual(address, token) &&
          isAddressEqual(args.from, holder) &&
          isAddressEqual(args.to, recipient) &&
          args.value === amount,
      );
      return pays ? { ok: true } : notIt;
    }

    const tx = await retryOnRateLimit(() => client.getTransaction({ hash }));
    const direct = tx.to && isAddressEqual(tx.from, holder) && isAddressEqual(tx.to, recipient);
    if (direct && tx.value === amount) return { ok: true };
    const { kind } = accountFor(toAccountsMap(state.accounts), holder);
    if (kind === "eoa") return notIt;
    const calls = callsOf(kind, holder, tx);
    if (calls === null) return { ok: false, reason: PAYMENT_UNCHECKED };
    const pays = calls.some(
      (call) =>
        isAddressEqual(call.to, recipient) &&
        call.value === amount &&
        (call.data === "0x" || call.data === undefined) &&
        (call.operation ?? 0) === 0,
    );
    return pays && executedBy(kind, holder, logs) ? { ok: true } : notIt;
  } catch (error) {
    console.warn(`[execution] can't check payment transaction ${hash}`, error);
    return { ok: false, reason: PAYMENT_UNCHECKED };
  }
}

/** {@link checkPayment} as a yes or no; the reason for a no goes to the console. */
export async function verifyPayment(state: ConsolidationState, hash: Hex): Promise<boolean> {
  const check = await checkPayment(state, hash);
  if (!check.ok) console.warn(`[execution] ${hash}: ${check.reason}`);
  return check.ok;
}
