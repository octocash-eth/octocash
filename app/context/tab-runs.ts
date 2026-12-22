import { flushSync } from "react-dom";
import { type Address, type Hex, isAddressEqual } from "viem";
import type { usePriceMap } from "~/context/token-price-provider";
import type { useConsolidationExecution } from "~/hooks/use-consolidation-execution";
import { accountFor, type SmartAccount, toAccountsMap } from "~/lib/accounts";
import {
  canReadRecords,
  findRecord,
  getSnapshot as getRecords,
  saveConsolidationRecord,
  storeConsolidation,
} from "~/lib/consolidation-store";
import { answerTo, getErrorMessage, RUNS_UNREADABLE } from "~/lib/errors";
import { checkPayment, provenUnpaid } from "~/lib/execution";
import { noteHeard } from "~/lib/open-sends";
import { formatPaymentAmount, gatheredAmount, paymentNeed, paymentStep } from "~/lib/payment";
import {
  insertTopUp,
  missingAfterTopUp,
  paymentPause,
  planTopUp,
  withAlreadyPaid,
  withKeptMoney,
  withoutOutcome,
  withPaid,
  withSendAgain,
  withSmartAccounts,
} from "~/lib/payment-topup";
import { balanceShortfall, isStillThere } from "~/lib/run-balances";
import { acquireRunLock, currentRunLock } from "~/lib/run-lock";
import {
  type DashboardForm,
  EMPTY_FORM,
  missingSigners,
  priceKey,
  type RunRequest,
  snapshotPrices,
} from "~/lib/run-record";
import { holdersForScope, type RunScope, runScope, scopeKey } from "~/lib/run-scope";
import { forgetDraft, saveDraft, savedDraft } from "~/lib/saved-draft";
import {
  type ConsolidationState,
  ERROR_CODES,
  type PaymentRecord,
  type TokenAmount,
  type TransactionStep,
} from "~/lib/types";
import { missingToGoOn, NO_PLAN, type RunSnapshot, RunStore, startablePlan } from "./run-store";

const ANOTHER_RUN = "Another consolidation is running";
const NO_WALLET = "Connect your wallet to continue.";
const WALLET_UNREACHABLE =
  "Your wallet is connected, but we can't reach it. Unlock it or switch it to another network, then try again.";
const CRASHED = "Something unexpected stopped this run. Check your wallet's activity, then resume it.";
const PLAN_CHANGED = "The plan has changed. Check it, then start again.";
const ALREADY_STARTED = "This plan was already started.";
const FAILED = "Something went wrong. Please try again.";
const NOT_SAVED = getErrorMessage(ERROR_CODES.RUN_NOT_SAVED).join(". ");
const UNREADABLE = `${getErrorMessage(ERROR_CODES.RUN_NOT_SAVED)[0]}. ${RUNS_UNREADABLE}`;
const NOT_SHORT = "This payment isn't waiting for more money.";
const NOT_UNSURE = "This payment isn't waiting for an answer about whether it was sent.";
const NOT_PAUSED_AT_PAYMENT = "This run isn't paused at its payment.";
const MAYBE_SENT =
  "This payment may already have gone out. Check your wallet's activity, then say whether it was sent.";
const NOT_PROVEN =
  "We couldn't prove on the chain that nothing was sent, so this payment stays open. Try again in a moment.";
const NOT_CONNECTED = "Money can only be added from a connected wallet, not from a Safe.";
const NOT_THIS_SAFE = "Money can only be added from the Safe that pays.";

/** How long a connected wallet gets to answer. */
const WALLET_TIMEOUT_MS = 10_000;

type ConfirmGas = (steps: TransactionStep[]) => Promise<boolean>;
export interface RunActions {
  /** Plans a new run. Replaces an earlier draft that wasn't started. */
  openDraft(request: RunRequest): void;
  /** Starts the plan on screen. Like the next three, it resolves when the run ends or didn't start. */
  start(): Promise<void>;
  /** Goes on with a stored run. With a failed step it is the same as `retry`, never a silent skip of that step. */
  resume(id: string): Promise<void>;
  retry(id: string): Promise<void>;
  /**
   * Makes a new request for the one in a Safe with this hash, which the person saw was replaced or failed. The executor
   * first proves that from the chain. `resume` and `retry` never make a second request, they stop there.
   */
  askAgain(id: string, safeTxHash: Hex): Promise<void>;
  /**
   * Goes on with the step that stopped at a question about something sent before (see send-gate.ts). With `forget` the
   * person says that this isn't in their wallet, so nothing asks about it again.
   */
  goOnAnyway(id: string, options?: { forget?: boolean }): Promise<void>;
  /** Leaves the last failed step out and goes on. */
  skip(id: string): Promise<void>;
  /** Makes the draft's plan again. */
  replan(): void;
  /**
   * For a payment that paused because too little arrived: plans `source` (fresh from the balances) into the holding
   * wallet, puts those steps before the payment, saves the run and goes on with it. A Safe's payment only takes money
   * from that Safe, an account's payment only from a connected wallet.
   */
  addTopUp(id: string, source: TokenAmount, confirmGas?: ConfirmGas): Promise<void>;
  /**
   * Ends a payment that hasn't gone out without paying: the money stays, and the run can't be resumed. Sends nothing.
   * When it has a request in a Safe, the executor first proves from the chain that this can't pay any more.
   */
  keepMoney(id: string): Promise<void>;
  /** For a payment that may or may not have been sent, once the person read that both payments can arrive. */
  sendPaymentAgain(id: string): Promise<void>;
  /**
   * Closes a payment nobody can tell was sent, for when nothing else helps (sent again, and then the money was gone).
   * It sends nothing, can't be resumed, and saves no outcome: neither "paid" nor "not sent".
   */
  closeWithoutOutcome(id: string): Promise<void>;
  /** Ends a payment that paused because the same one had arrived already. It sends nothing and can't be resumed. */
  closeAsPaid(id: string): Promise<void>;
  /** Checks on chain that `hash` is this payment; true when it is and the run is saved as paid. A wrong one changes nothing. */
  confirmPaid(id: string, hash: Hex): Promise<boolean>;
  /**
   * Changes what is chosen on the dashboard, or in a Safe. A change by the person makes the form one for the wallets and
   * Safes of now. One the page makes by itself, like storing what it shows, doesn't.
   */
  updateForm(
    scope: RunScope,
    update: (form: DashboardForm) => DashboardForm,
    options?: { isAutomatic?: boolean },
  ): void;
  /** Forgets what is chosen everywhere. A draft stays. */
  forgetForms(): void;
}

interface RunContextValue {
  store: RunStore;
  actions: RunActions;
  engine: EngineLink;
}

/** What a run needs from the mounted components, as of the last render. */
interface Engine {
  connected: readonly Address[];
  wallet: WalletStatus;
  priceFor: ReturnType<typeof usePriceMap>["priceFor"];
  execution: ReturnType<typeof useConsolidationExecution>;
  /** Which of these wallets are smart wallets, read from the chain now. */
  detectSmart: (addresses: readonly Address[]) => Promise<SmartAccount[]>;
}

/** How far wagmi is with the wallet client, which it asks the connector for after mounting and after every switch. */
export interface WalletStatus {
  isReady: boolean;
  /** Also while wagmi reconnects after a reload, before it can ask. */
  isWaiting: boolean;
  hasFailed: boolean;
  failures: number;
  retry: () => unknown;
}

interface EngineLink {
  /** Whether there is a provider that can mount it. */
  canMount: boolean;
  current: Engine | null;
  waiting: (() => void)[];
  replan: (() => Promise<void>) | null;
}

/** False when the state couldn't be stored; then it waits in memory until there is room. */
export function saveRun(state: ConsolidationState): boolean {
  if (storeConsolidation(state)) return true;
  saveConsolidationRecord(state);
  return false;
}

function askBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true; // older browsers
}

/** Whether an address is one of the person's own: a connected wallet, or a Safe they have. */
function isOwnAddress(request: RunRequest, connected: readonly Address[], address: Address): boolean {
  return (
    connected.some((wallet) => wallet.toLowerCase() === address.toLowerCase()) ||
    accountFor(request.accounts, address).kind === "safe"
  );
}

/**
 * Whose the destination is, saved when the run starts. Left out for a 0zk address: nobody can tell whose that is. For a
 * payment the destination is the holding wallet, so the mark of whoever is paid goes on the payment.
 */
export function ownDestination(
  request: RunRequest,
  connected: readonly Address[],
): { destinationIsOwn?: boolean; payment?: PaymentRecord } {
  const { walletAddress, railgunAddress } = request.destinationToken;
  const payment = request.payment && {
    payment: { ...request.payment, recipientIsOwn: isOwnAddress(request, connected, request.payment.recipient) },
  };
  if (railgunAddress) return { ...payment };
  return { destinationIsOwn: isOwnAddress(request, connected, walletAddress), ...payment };
}

export interface TabRuns extends RunContextValue {
  followOtherRun: () => Promise<void>;
  onWalletChange: () => void;
  onCrash: () => void;
  onMount: () => void;
  onUnmount: () => void;
}

/** The forms with this one for `scope`, or without one for it. */
function withForm(forms: RunSnapshot["forms"], scope: RunScope, form: DashboardForm | undefined): RunSnapshot["forms"] {
  const { [scopeKey(scope)]: _, ...others } = forms;
  return form ? { ...others, [scopeKey(scope)]: form } : others;
}

function createTabRuns(): TabRuns {
  const store = new RunStore();
  const engine: EngineLink = { canMount: false, current: null, waiting: [], replan: null };
  let revision = 0;
  // Goes up when this tab takes or gives up the lock, which makes an answer about it from before worthless.
  let lockChanges = 0;

  const fail = (id: string, message: string, cause?: "wallet" | "other-run") =>
    store.set({ startError: { id, message, cause } });
  const clearErrorAbout = (cause: "wallet" | "other-run") => {
    if (store.get().startError?.cause === cause) store.set({ startError: null });
  };

  /** Looks up whether another tab has a run going on; null when this tab got in between. */
  const refreshLock = async (): Promise<boolean | null> => {
    const before = lockChanges;
    const { id, held } = await currentRunLock();
    if (store.busyId !== null || before !== lockChanges) return null;
    const elsewhereId = held ? id : null;
    const { elsewhereId: known, isElsewhereKnown } = store.get();
    if (known !== elsewhereId || !isElsewhereKnown) store.set({ elsewhereId, isElsewhereKnown: true });
    return held;
  };
  const followOtherRun = async () => {
    if ((await refreshLock()) === false) clearErrorAbout("other-run");
  };

  /** False when the provider is gone: nothing should start later, when the person happens to come back. */
  const mountEngine = async (): Promise<boolean> => {
    if (!engine.current) {
      await null; // out of any React effect this was called from, where flushSync does nothing
      if (engine.canMount) flushSync(() => store.set({ isEngineOn: true }));
    }
    while (!engine.current && engine.canMount) {
      await new Promise<void>((resolve) => engine.waiting.push(resolve));
    }
    return engine.current !== null;
  };

  /**
   * Waits until a connected wallet has answered. Returns at once when there is nothing to wait for, also when none is
   * connected. Whether there is a wallet is judged afterwards, by {@link hasWallet}.
   */
  const waitForWallet = async () => {
    const deadline = Date.now() + WALLET_TIMEOUT_MS;
    // It failed before this click, so ask again and don't count that one.
    const old = engine.current?.wallet;
    const oldFailures = old?.hasFailed ? old.failures : 0;
    if (old?.hasFailed) void old.retry();
    while (engine.current && engine.current.connected.length > 0) {
      const { isReady, isWaiting, hasFailed, failures } = engine.current.wallet;
      const left = deadline - Date.now();
      if (isReady || left <= 0 || !(isWaiting || (hasFailed && failures === oldFailures))) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        engine.waiting.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  /** Says so when there isn't one. */
  const hasWallet = (id: string): boolean => {
    if (!engine.current) return false;
    const { connected, wallet } = engine.current;
    if (wallet.isReady) return true;
    const isUnreachable = connected.length > 0 && (wallet.isWaiting || wallet.hasFailed);
    fail(id, isUnreachable ? WALLET_UNREACHABLE : NO_WALLET, "wallet");
    return false;
  };

  const onMount = () => {
    engine.canMount = true;
  };
  /** A run goes on. A draft is dropped, since nothing would plan it again when the wallets change. */
  const onUnmount = () => {
    engine.canMount = false;
    for (const resolve of engine.waiting.splice(0)) resolve();
    store.set({ isEngineOn: false, draft: null, plan: NO_PLAN, forms: {}, isElsewhereKnown: false, startError: null });
  };

  /** The run to execute for the plan on screen, stored; null when it can't start. */
  const prepareStart = async (id: string, shown: ConsolidationState): Promise<PreparedRun | null> => {
    const isReady = (): boolean => {
      const snapshot = store.get();
      if (startablePlan(snapshot) !== shown) {
        if (snapshot.draft?.request.id === id) fail(id, PLAN_CHANGED);
        return false;
      }
      // Storing it again would write over what that run has sent.
      if (findRecord(getRecords(), id)) fail(id, ALREADY_STARTED);
      else if (missingSigners(shown, engine.current?.connected ?? []).length > 0)
        return false; // shown by useRun
      else return hasWallet(id);
      return false;
    };
    await waitForWallet();
    if (!isReady()) return null;
    const shortfall = await balanceShortfall(shown.sourceTokens);
    await waitForWallet(); // the chain or account may have been switched meanwhile
    if (!isReady()) return null;
    if (shortfall) {
      fail(id, shortfall);
      return null;
    }

    const { draft, plan } = store.get();
    if (!draft || !engine.current) return null;
    const { connected, priceFor, execution } = engine.current;
    const state: ConsolidationState = {
      ...shown,
      kind: draft.request.kind,
      prices: snapshotPrices(shown, priceFor),
      ...ownDestination(draft.request, connected),
      updatedAt: Date.now(),
    };
    return {
      isNew: true,
      run: { state, request: draft.request, warnings: plan.warnings },
      execution,
      execute: execution.executeOrResume,
    };
  };

  /** The run to go on with, as it is stored now; null when it can't go on. */
  const prepareContinue = async (
    id: string,
    action: "continue" | "skip" | "anyway" | "forget",
    askAgain?: Hex,
  ): Promise<PreparedRun | null> => {
    await waitForWallet();
    // Reads storage again, with what this tab couldn't store yet on top: that may have a hash that isn't stored.
    const state = findRecord(getRecords(), id);
    if (!state || state.status === "completed" || state.status === "partial" || !engine.current) return null;
    const { connected, execution } = engine.current;
    const missing = missingToGoOn(state, action === "skip" ? "skip" : "continue", connected);
    if (missing === null || missing.length > 0) return null; // shown by useRun
    if (!hasWallet(id)) return null;
    const { executeOrResume, retryFailedStep, skipFailedStep } = execution;
    const hasFailed = state.plan.some((step) => step.status === "failed");
    const goOn = hasFailed ? retryFailedStep : executeOrResume;
    if (action === "anyway" || action === "forget") {
      const execute = () => execution.goOnAnyway(action === "forget");
      return { isNew: false, run: { state, ...ownOf(id) }, execution, execute };
    }
    const execute = action === "skip" ? skipFailedStep : askAgain ? () => execution.askAgain(askAgain) : goOn;
    return { isNew: false, run: { state, ...ownOf(id) }, execution, execute };
  };

  /** What this tab knows of the run with this id: the request and warnings it was planned with. */
  const ownOf = (id: string): Pick<PreparedRun["run"], "request" | "warnings"> => {
    const { run } = store.get();
    const own = run?.state.id === id ? run : null;
    return { request: own?.request ?? null, warnings: own?.warnings ?? [] };
  };

  /** A change to a stored run, which is saved before anything else happens: then it runs with `execute`. */
  const changed = (id: string, state: ConsolidationState, execute?: () => Promise<void>): PreparedRun | null => {
    if (!engine.current) return null;
    const { execution } = engine.current;
    return { isNew: true, run: { state, ...ownOf(id) }, execution, execute: execute ?? execution.executeOrResume };
  };

  const prepareTopUp = async (
    id: string,
    source: TokenAmount,
    confirmGas?: ConfirmGas,
  ): Promise<PreparedRun | null> => {
    await waitForWallet();
    const state = findRecord(getRecords(), id);
    const payment = state && paymentStep(state);
    if (!state || !payment || !engine.current) return null;
    if (paymentPause(state) !== ERROR_CODES.PAYMENT_SHORTFALL) {
      fail(id, NOT_SHORT);
      return null;
    }
    const { connected, priceFor, detectSmart } = engine.current;
    const accounts = toAccountsMap(state.accounts);
    const scope = runScope(state);
    // A Safe is never connected itself, only its owners are: who has to sign is checked below, with the new steps.
    const isConnected =
      scope.kind === "safe" || connected.some((address) => isAddressEqual(address, source.walletAddress));
    if (!isConnected || holdersForScope([source.walletAddress], accounts, scope).length === 0) {
      fail(id, scope.kind === "safe" ? NOT_THIS_SAFE : NOT_CONNECTED);
      return null;
    }
    if (!hasWallet(id)) return null;

    const holding = payment.inputTokens[0].walletAddress;
    const inPlace =
      source.chainId === payment.chainId &&
      isAddressEqual(source.token, payment.outputToken.token) &&
      isAddressEqual(source.walletAddress, holding);
    // Fresh from the chain. In the holding wallet it has to be there on top of what the run gathered.
    const gathered = inPlace ? gatheredAmount(payment, state.results, state.plan) : 0n;
    const shortfall = await balanceShortfall([{ ...source, amount: source.amount + gathered }]);
    if (shortfall) {
      fail(id, shortfall);
      return null;
    }

    let next: ConsolidationState;
    try {
      let known = state;
      let steps: TransactionStep[] = [];
      if (!inPlace) {
        // A wallet connected since the run was planned isn't in its accounts, and would count as a plain one.
        const unknown = connected.filter((address) => !accounts.has(address.toLowerCase()));
        known = withSmartAccounts(state, await detectSmart(unknown));
        steps = await planTopUp(known, source, connected);
      }
      next = insertTopUp(known, steps, source, priceFor);
      if (missingAfterTopUp(next) > 0n) {
        // Nothing was added: what is missing is still all of it.
        const need = paymentNeed(payment);
        const have = gatheredAmount(payment, state.results, state.plan);
        const { decimals, symbol } = state.destinationToken;
        const price = state.prices?.[priceKey(state.destinationToken)];
        fail(
          id,
          `This isn't enough. You need ${formatPaymentAmount(need - have, decimals, price, "up")} ${symbol} more.`,
        );
        return null;
      }
      const deposits = steps.filter((step) => step.type === "gas-topup");
      if (deposits.length && !(await confirmGas?.(deposits))) return null;
    } catch (error) {
      console.warn("[run] can't add to the payment", error);
      fail(id, error instanceof Error ? error.message.replace(/^PlanningError:\s*/, "") : FAILED);
      return null;
    }
    const missing = missingToGoOn(next, "continue", engine.current?.connected ?? []);
    if (missing === null || missing.length > 0) return null; // shown by useRun
    return changed(id, next);
  };

  /** The one way to run anything: guard, lock, check, run, release. */
  const perform = async (id: string, prepare: () => Promise<PreparedRun | null>) => {
    if (store.busyId !== null) {
      if (store.busyId !== id) fail(id, ANOTHER_RUN, "other-run");
      return;
    }
    store.busyId = id;
    store.set({ startError: null, startingId: id });

    let release: (() => void) | null = null;
    let ended: ConsolidationState | null = null;
    try {
      if (!(await mountEngine())) return;
      release = await acquireRunLock(id);
      if (!release) {
        fail(id, ANOTHER_RUN, "other-run");
        return;
      }
      lockChanges++;
      const prepared = await prepare();
      if (!prepared) return;
      const { isNew, run, execution, execute } = prepared;
      // Nothing is awaited from here until it runs, so nobody sees a stored run that isn't running yet.
      if (isNew && !storeConsolidation(run.state)) {
        fail(id, canReadRecords() ? NOT_SAVED : UNREADABLE);
        return;
      }
      const { draft, plan, forms } = store.get();
      store.set({
        run,
        startingId: null,
        runningId: id,
        // However it stops now, that is news again.
        seenId: null,
        liveProgress: {},
        elsewhereId: null,
        isElsewhereKnown: true,
        // It isn't a draft anymore, which also unmounts its planner.
        ...(draft?.request.id === id
          ? { draft: null, plan: NO_PLAN, forms: withForm(forms, draft.request.scope, undefined) }
          : { draft, plan }),
      });
      // It is a record now, and never a plan to make again.
      if (savedDraft(id)) forgetDraft();
      window.addEventListener("beforeunload", askBeforeLeaving);
      execution.load(run.state);
      try {
        await execute();
      } finally {
        ended = execution.currentState();
      }
    } catch (error) {
      console.error("[run] failed", error);
      fail(id, FAILED);
    } finally {
      window.removeEventListener("beforeunload", askBeforeLeaving);
      release?.();
      lockChanges++;
      store.busyId = null;
      store.set({ startingId: null, runningId: null, liveProgress: {} });
      // This run was the other one for whoever clicked in the meantime.
      if (store.get().startError?.id !== id) clearErrorAbout("other-run");
      void refreshLock();
    }
    if (!ended) return;
    for (const listener of [...store.endListeners]) {
      try {
        listener(ended);
      } catch (error) {
        console.error("[run] a listener failed", error);
      }
    }
  };

  const goOn = (id: string) => perform(id, () => prepareContinue(id, "continue"));
  const actions: RunActions = {
    openDraft: (request) => {
      if (store.get().draft?.request === request) {
        store.set({ startError: null });
        return;
      }
      saveDraft(request);
      store.set({
        isEngineOn: true,
        draft: { request, revision: ++revision },
        plan: NO_PLAN,
        forms: withForm(store.get().forms, request.scope, request.form),
        startError: null,
      });
    },
    start: async () => {
      const shown = startablePlan(store.get());
      if (shown) await perform(shown.id, () => prepareStart(shown.id, shown));
    },
    resume: goOn,
    retry: goOn,
    askAgain: (id, safeTxHash) => perform(id, () => prepareContinue(id, "continue", safeTxHash)),
    goOnAnyway: (id, { forget = false } = {}) => perform(id, () => prepareContinue(id, forget ? "forget" : "anyway")),
    skip: (id) => perform(id, () => prepareContinue(id, "skip")),
    replan: () => {
      store.set({ startError: null });
      void engine.replan?.();
    },
    addTopUp: (id, source, confirmGas) => perform(id, () => prepareTopUp(id, source, confirmGas)),
    keepMoney: (id) =>
      perform(id, async () => {
        const state = findRecord(getRecords(), id);
        if (!state) return null;
        const step = paymentStep(state);
        const execution = step?.execution;
        const hasRequest =
          execution?.via === "safe" && state.metadata?.safe?.proposals?.[execution.batchId] !== undefined;
        // Not from the page, nor from what an earlier try saved.
        const unpaid = paymentPause(state) && hasRequest ? await provenUnpaid(state) : state;
        // What replaced the request may have spent the money, as when the owners paid by hand.
        const isPlaceUnknown =
          step !== undefined &&
          unpaid !== null &&
          hasRequest &&
          !(await isStillThere({
            ...step.inputTokens[0],
            amount: gatheredAmount(step, unpaid.results, unpaid.plan),
          }));
        const kept = unpaid && withKeptMoney(unpaid, isPlaceUnknown);
        if (!kept) {
          fail(id, !paymentPause(state) ? NOT_PAUSED_AT_PAYMENT : hasRequest ? NOT_PROVEN : MAYBE_SENT);
          return null;
        }
        return changed(id, kept, async () => {});
      }),
    closeAsPaid: (id) =>
      perform(id, async () => {
        const state = findRecord(getRecords(), id);
        if (!state) return null;
        const closed = withAlreadyPaid(state);
        if (!closed) {
          fail(id, NOT_PAUSED_AT_PAYMENT);
          return null;
        }
        const paidBefore = closed.payment?.paidBefore ?? [];
        return changed(id, closed, async () => noteHeard(id, paidBefore, true, true));
      }),
    closeWithoutOutcome: (id) =>
      perform(id, async () => {
        const state = findRecord(getRecords(), id);
        if (!state) return null;
        const closed = withoutOutcome(state);
        if (!closed) {
          fail(id, paymentPause(state) ? NOT_UNSURE : NOT_PAUSED_AT_PAYMENT);
          return null;
        }
        return changed(id, closed, async () => {});
      }),
    sendPaymentAgain: (id) =>
      perform(id, async () => {
        await waitForWallet();
        const state = findRecord(getRecords(), id);
        if (!state || !engine.current) return null;
        if (paymentPause(state) !== ERROR_CODES.PAYMENT_UNCERTAIN) {
          fail(id, NOT_UNSURE);
          return null;
        }
        const missing = missingToGoOn(state, "continue", engine.current.connected);
        if (missing === null || missing.length > 0) return null; // shown by useRun
        if (!hasWallet(id)) return null;
        const next = withSendAgain(state);
        // From the state before that: it names what can go through as well.
        const goOnAnyway = answerTo(paymentStep(state)?.error);
        const { execution } = engine.current;
        return next && changed(id, next, () => execution.executeOrResume({ goOnAnyway }));
      }),
    confirmPaid: async (id, hash) => {
      let isPaid = false;
      await perform(id, async () => {
        const state = findRecord(getRecords(), id);
        if (!state) return null;
        if (!paymentPause(state)) {
          fail(id, NOT_PAUSED_AT_PAYMENT);
          return null;
        }
        const check = await checkPayment(state, hash);
        if (!check.ok) {
          fail(id, check.reason);
          return null;
        }
        const next = withPaid(state, hash);
        return (
          next &&
          changed(id, next, async () => {
            isPaid = true;
          })
        );
      });
      return isPaid;
    },
    updateForm: (scope, update, { isAutomatic = false } = {}) => {
      const { forms } = store.get();
      const form = forms[scopeKey(scope)];
      const next = update(form ?? EMPTY_FORM);
      if (next === form) return;
      // Made for the wallets of now: the form's guard writes which those are.
      store.set({ forms: withForm(forms, scope, isAutomatic ? next : { ...next, madeFor: undefined }) });
    },
    forgetForms: () => {
      if (Object.keys(store.get().forms).length > 0) store.set({ forms: {} });
    },
  };

  const onWalletChange = () => clearErrorAbout("wallet");
  const onCrash = () => {
    if (store.busyId !== null) fail(store.busyId, CRASHED);
  };

  return { store, actions, engine, followOtherRun, onWalletChange, onCrash, onMount, onUnmount };
}

/**
 * The runs of this tab. Outside React, because a run goes on when the person leaves the app pages, which unmounts the
 * provider, and it has to be found again when they come back.
 */
let tabRuns: TabRuns | null = null;

export function getTabRuns(): TabRuns {
  // While prerendering every render gets its own empty one, and nothing is kept.
  if (typeof window === "undefined") return createTabRuns();
  tabRuns ??= createTabRuns();
  return tabRuns;
}

/** Makes the next provider start from nothing, for tests. An execution that is going on isn't stopped. */
export function forgetTabRuns() {
  window.removeEventListener("beforeunload", askBeforeLeaving);
  tabRuns = null;
}

interface PreparedRun {
  /** It still has to be stored: a new run, or a change to a stored one. */
  isNew: boolean;
  run: NonNullable<RunSnapshot["run"]>;
  execution: Engine["execution"];
  execute: () => Promise<void>;
}
