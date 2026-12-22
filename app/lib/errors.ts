import type { Address } from "viem";
import type { GoOnAnyway } from "./open-sends";
import type { ErrorCode, FoundSend, PaidBefore, TransactionError } from "./types";
import { ERROR_CODES } from "./types";

/**
 * User-friendly error messages for each error code (T021)
 */
export const ERROR_MESSAGES: Record<ErrorCode, [string, string]> = {
  [ERROR_CODES.USER_REJECTED]: ["Transaction cancelled", "Click retry to try again."],
  [ERROR_CODES.INSUFFICIENT_GAS]: ["Insufficient funds for gas", "Add more ETH and retry."],
  [ERROR_CODES.INSUFFICIENT_INPUT_BALANCE]: [
    "Not enough tokens to execute this step",
    "The wallet's balance is below the planned input amount. Top up and retry, or skip this step.",
  ],
  [ERROR_CODES.SLIPPAGE_EXCEEDED]: ["Price changed too much", "Retry for new quote."],
  [ERROR_CODES.SWAP_ROUTE_FAILED]: [
    "Swap route unavailable",
    "A liquidity source on the quoted route is failing right now. Nothing was sent. Retry for a new quote.",
  ],
  [ERROR_CODES.RPC_ERROR]: ["Network error", "Check connection and retry."],
  [ERROR_CODES.TIMEOUT]: [
    "Transaction took too long",
    "It may still be processing. Check again to see if it went through.",
  ],
  [ERROR_CODES.TX_NOT_BROADCAST]: [
    "Transaction wasn't broadcast",
    "Your wallet signed the transaction, but we can't find it on the network. It may still go through, so check again.",
  ],
  [ERROR_CODES.SEND_UNCERTAIN]: [
    "We can't tell if this was sent",
    "Check your wallet's activity. If the request is still open in your wallet, reject it first.",
  ],
  [ERROR_CODES.EARLIER_SEND_OPEN]: [
    "An earlier transaction may still go through",
    "It spends the same tokens, and we can't replace it. Check your wallet's activity. If you continue this run, both can go through.",
  ],
  [ERROR_CODES.EARLIER_SEND_LANDED]: [
    "An earlier transaction went through after all",
    "It spent some of the same tokens, so check what you still want to send before you go on. Nothing new was sent.",
  ],
  [ERROR_CODES.WOULD_CANCEL_EARLIER]: [
    "An earlier transaction is still waiting",
    "It moves something else. If you continue this run, this transaction takes its place, and the earlier one won't go through.",
  ],
  [ERROR_CODES.EARLIER_SENDS_UNREADABLE]: [
    "We can't read all your earlier transactions",
    "What your browser saved about them is damaged, so one we don't know of may still go through. Check your wallet's activity before you continue.",
  ],
  [ERROR_CODES.NONCE_IGNORED]: [
    "Your wallet didn't replace the earlier transaction",
    "It sent this one next to it, so both can go through. If one is still pending in your wallet, cancel it there.",
  ],
  [ERROR_CODES.NOT_FINAL]: [
    "Waiting for the network",
    "The network hasn't confirmed an earlier transaction for good yet. Nothing new was sent. Retry to keep waiting.",
  ],
  [ERROR_CODES.RUN_NOT_SAVED]: [
    "We couldn't save this run",
    "Your browser's storage is full, so nothing was sent. Delete old runs in History, then try again.",
  ],
  [ERROR_CODES.PAYMENT_SHORTFALL]: [
    "Payment paused",
    "Less arrived than the payment needs. Nothing has been sent, and the money is in your wallet.",
  ],
  [ERROR_CODES.PAYMENT_UNCERTAIN]: [
    "We can't tell if this payment was sent",
    "Check your wallet's activity before sending again.",
  ],
  [ERROR_CODES.ATTESTATION_TIMEOUT]: [
    "Bridge attestation not received within 20 minutes",
    "The money may be stuck in CCTPv2, use Resume from History to continue the transaction.",
  ],
  [ERROR_CODES.OMNIBRIDGE_TIMEOUT]: [
    "Omnibridge transfer not confirmed in time",
    "The bridge may still be processing. Retry to keep waiting, or use Resume from History.",
  ],
  [ERROR_CODES.GAS_FUNDING_REQUIRED]: ["More gas needed", "Add native currency and retry."],
  [ERROR_CODES.GAS_TOPUP_TIMEOUT]: [
    "Gas delivery timed out",
    "The gas refuel may still be processing. Retry to check again.",
  ],
  [ERROR_CODES.SAFE_NOT_DEPLOYED]: [
    "Safe not deployed on this chain",
    "The Safe has no verified deployment there. Pick a chain where the Safe exists, or a different wallet.",
  ],
  [ERROR_CODES.SMART_ACCOUNT_NOT_DEPLOYED]: [
    "Smart wallet not deployed on this chain",
    "The smart wallet has no contract code there. Pick a chain where it is deployed, or a different wallet.",
  ],
  [ERROR_CODES.BUNDLE_NOT_CONFIRMED]: [
    "Waiting for the wallet to confirm",
    "The batch was submitted to your smart wallet but hasn't confirmed yet. Retry to keep waiting, or check your wallet's activity.",
  ],
  [ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT]: ["Waiting for signatures", "Other owners still have to sign this in Safe."],
  [ERROR_CODES.SAFE_TX_SUPERSEDED]: [
    "Safe transaction was replaced",
    "A co-signer rejected or replaced this transaction in the Safe. Retry to create a fresh proposal.",
  ],
  [ERROR_CODES.SAFE_QUEUE_BLOCKED]: [
    "Waiting for an earlier transaction",
    "It isn't this transaction's turn yet. The Safe has to use the numbers before it first. Retry after that.",
  ],
  [ERROR_CODES.SAFE_SIGNATURE_REFUSED]: [
    "The Safe didn't accept a signature",
    "The owners can execute or reject this request in Safe. Continue here after that.",
  ],
  [ERROR_CODES.SAFE_NOT_OWNER]: [
    "Not a Safe owner",
    "The connected wallet is not an owner of this Safe on this chain. Connect an owner account.",
  ],
  [ERROR_CODES.SAFE_SERVICE_ERROR]: [
    "Safe Transaction Service error",
    "Proposing to the Safe service failed. Please retry.",
  ],
  [ERROR_CODES.PLANNING_ERROR]: ["Failed to plan transaction", "Please try again."],
  [ERROR_CODES.PLAN_OUTDATED]: [
    "Plan is out of date",
    "The swap route or contract this plan was made for has changed. Nothing was sent. Plan again to continue.",
  ],
  [ERROR_CODES.UNSUPPORTED_ROUTE]: ["This route is not supported", "Please try with different tokens."],
  [ERROR_CODES.EXTERNAL_API_ERROR]: ["External service error", "Please retry."],
  [ERROR_CODES.EXECUTION_ERROR]: ["Transaction failed", "Please try again."],
  [ERROR_CODES.UNEXPECTED_ERROR]: ["An unexpected error occurred", "Please try again."],
};

/**
 * A step may already have been sent (no hash was saved) so sending again could pay twice.
 * Mapped by name in {@link createTransactionError}, never by message text.
 */
export class SendUncertainError extends Error {
  override name = "SendUncertainError";
  /** A node shows that it waits to be mined. */
  isWaiting = false;
  /** The person chose to send it again, and nothing was sent because that still can't be told. */
  isRepeated = false;
  /** Part of it went through, and nobody can tell which calls are left: it can't be sent again at all. */
  isPartUnknown = false;
  /** What it is about (open-sends.ts): the answer to send it again counts for these only. */
  sends: string[] = [];
}

/**
 * The payment may already have gone out, so it isn't sent again by itself: the person checks and decides.
 * A {@link SendUncertainError}, so everything that keeps an uncertain send from repeating applies to it too.
 */
export class PaymentUncertainError extends SendUncertainError {
  override name = "PaymentUncertainError";
}

/** Instead of "we can't tell", when a node shows it waiting. */
const WAITING_TEXTS: Partial<Record<ErrorCode, [string, string]>> = {
  [ERROR_CODES.SEND_UNCERTAIN]: [
    "Your transaction is still waiting",
    "The network hasn't processed it yet, and we can't be sure that your wallet replaces it. If you send it again, both can go through.",
  ],
  [ERROR_CODES.PAYMENT_UNCERTAIN]: [
    "This payment is still waiting",
    "The network hasn't processed it yet. If you send it again, both can arrive.",
  ],
};

/** What the gate (send-gate.ts) says instead of giving permission. Nothing new was sent. */
export class NotAllowedError extends Error {}

/** What a question of the gate is about: the answer counts for these sends only. */
type AskedAbout = { id: string; hashes: string[]; bundleId?: string }[];
/** Title and text, when those of the code don't say it well enough. `inSafe`: where something waits for signatures. */
interface Wording {
  text?: [string, string];
  inSafe?: { chainId: number; address: Address };
}
class GateQuestionError extends NotAllowedError {
  readonly sends: string[];
  readonly wording: Wording;
  /** None of them ever got a hash or an id, so nothing can tell that it is gone. Only the person can. */
  readonly areUntraceable: boolean;
  constructor(message: string, about: AskedAbout, wording: Wording = {}) {
    super(message);
    this.wording = wording;
    this.sends = about.map(({ id }) => id);
    // What waits in a Safe isn't in a wallet, so that can't be the answer to it.
    this.areUntraceable =
      !wording.inSafe && about.every(({ hashes, bundleId }) => hashes.length === 0 && bundleId === undefined);
  }
}

/** What makes an earlier send matter for this one. */
export type EarlierKind = "payment-in-safe" | "request-in-safe" | "payment" | "replacing" | "tokens" | "forgotten";

const BOTH = "If you continue this run, both can go through.";
const EARLIER_TEXTS: Record<Exclude<EarlierKind, "tokens">, [string, string]> = {
  "payment-in-safe": [
    "The same payment already waits for signatures",
    "It pays the same amount to the same address{network}. Wait for that one, or continue this run to send a second payment.",
  ],
  "request-in-safe": [
    "A request already waits for signatures",
    `It spends the same tokens in this Safe, and the owners can still execute it. ${BOTH}`,
  ],
  payment: [
    "The same payment may still go through",
    `You sent the same amount to the same address{network} before, and that can still arrive. ${BOTH}`,
  ],
  forgotten: [
    "An older transaction may still be waiting",
    `An earlier version of Octocash used this smart wallet in the last day, and didn't save everything it sent. Look in your wallet whether something still waits there. ${BOTH}`,
  ],
  replacing: [
    "An earlier transaction may still go through",
    `It spends the same tokens. This one asks your wallet to replace it, but we can't be sure that your wallet does that. ${BOTH}`,
  ],
};
/** How many transactions these are, as text. One can stand for several things that were asked for. */
function manyOf(about: { id: string; hashes?: string[]; hash?: string; bundleId?: string }[]): string | undefined {
  const count = new Set(about.map(({ id, hash, hashes = [], bundleId }) => hash ?? hashes[0] ?? bundleId ?? id)).size;
  return count < 2 ? undefined : count === 2 ? "Two" : String(count);
}

const EARLIER_ORDER = Object.keys(EARLIER_TEXTS) as Exclude<EarlierKind, "tokens">[];

/** Something sent before spends the same tokens or pays the same, can still go through, and nothing surely prevents that. */
export class EarlierSendOpenError extends GateQuestionError {
  override name = "EarlierSendOpenError";
  /** `network`: its name, for a payment on another one than this. */
  constructor(
    about: (AskedAbout[number] & {
      kind?: EarlierKind;
      chainId?: number;
      network?: string;
      safe?: { address: Address };
    })[],
  ) {
    const kinds = new Set(about.map(({ kind = "tokens" }) => kind));
    const main = EARLIER_ORDER.find((kind) => kinds.has(kind));
    const isReplacing = main === "replacing";
    const many = main && !isReplacing ? undefined : manyOf(about);
    const how = isReplacing
      ? "This one asks your wallet to replace one of them, but we can't be sure that your wallet does that."
      : "We can't replace them, so check your wallet's activity.";
    const ofMany = [
      `${many} earlier transactions may still go through`,
      `They spend the same tokens. ${how} If you continue this run, all of them can go through.`,
    ];
    const [title, message] = many ? ofMany : main ? EARLIER_TEXTS[main] : [];
    const isPayment = main === "payment-in-safe" || main === "payment";
    const hasOther = isPayment && [...kinds].some((kind) => !kind.startsWith("payment"));
    const more = hasOther ? " Something else that spends the same tokens can go through too." : "";
    const waiting = about.find(({ kind }) => kind === main && kind?.endsWith("in-safe"));
    const { chainId, safe } = waiting ?? {};
    const of = about.filter(({ kind }) => kind === main);
    // One on this network needs no name, and is the first to look for.
    const network = of.every((one) => one.network)
      ? ` on ${[...new Set(of.map((one) => one.network))].join(" and ")}`
      : "";
    super("An earlier send can still go through", about, {
      ...(title && message ? { text: [title, message.replace("{network}", network) + more] } : {}),
      ...(chainId !== undefined && safe ? { inSafe: { chainId, address: safe.address } } : {}),
    });
  }
}

const UNDONE_TEXT: [string, string] = [
  "The network undid an earlier transaction",
  "It had finished, and may still go through again. If you continue this run, this transaction takes its place, and the earlier one won't go through.",
];

/** Something sent before spends other tokens, and can only be replaced: this one would get the same nonce. */
export class WouldCancelError extends GateQuestionError {
  override name = "WouldCancelError";
  /** `isUndone`: one of them had finished its step, and the network undid that. */
  constructor(about: AskedAbout, isUndone = false) {
    super(
      "An earlier transaction of this wallet is still waiting, and this one would take its place",
      about,
      isUndone ? { text: UNDONE_TEXT } : {},
    );
  }
}

/** A part of what was saved about earlier sends is damaged, so something that can still go through may be missing. */
export class SendsUnreadableError extends NotAllowedError {
  override name = "SendsUnreadableError";
  constructor() {
    super("What was sent before can't be read completely");
  }
}

const ALREADY_PAID_TEXT: [string, string] = [
  "This payment already arrived",
  "The same amount went to the same address before. Nothing new was sent. If you continue this run, they are paid a second time.",
];

/** Something sent before went through after all, with the same tokens. Nothing new was sent. */
export class EarlierSendLandedError extends NotAllowedError {
  override name = "EarlierSendLandedError";
  /** To hear that the same payment arrived is no yes to paying it again, so that is a question. */
  readonly paidBefore: PaidBefore[];
  /** `found`: what to note as told, once the person can see this (`noteHeard` in open-sends.ts). */
  constructor(readonly found: FoundSend[] = []) {
    super("An earlier send went through");
    this.paidBefore = found.flatMap(({ paid }) => (paid ? [paid] : []));
  }
}

/**
 * The wallet gave a transaction another nonce than we asked for, so it doesn't replace the one it had to. A
 * {@link SendUncertainError}: nothing goes out again by itself.
 */
export class NonceIgnoredError extends SendUncertainError {
  override name = "NonceIgnoredError";
}

/**
 * What was about to be sent couldn't be saved, so it wasn't sent: a reload would
 * have forgotten about it. Mapped by name, like {@link SendUncertainError}.
 */
export class RunNotSavedError extends Error {
  override name = "RunNotSavedError";
  constructor() {
    super("The run couldn't be stored, so nothing was sent");
  }
}

/**
 * Whether the user said no in the wallet, which proves nothing was sent. Looks
 * through the causes, since viem wraps what the wallet answered.
 */
export function isUserRejection(error: unknown): boolean {
  let current = error as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; depth < 10 && current; depth++) {
    if (current.code === 4001 || current.name === "UserRejectedRequestError") return true;
    if (typeof current.message === "string" && /user rejected|user_rejected/i.test(current.message)) return true;
    current = current.cause as typeof current;
  }
  return false;
}

/**
 * Codes by which a wallet says that it didn't do what was asked: the user or the site isn't allowed (4001, 4100), it
 * doesn't know the method, the network or its parameters (4200, 4902, -32601, -32602), or it can't send such a bundle
 * (5700 to 5760). Not -32000 or -32603, which wallets also give when something went wrong after sending.
 */
const REFUSAL_CODES = new Set([4001, 4100, 4200, 4902, -32601, -32602, 5700, 5710, 5740, 5750, 5760]);

/** Whether the wallet's answer proves that nothing was sent. */
export function isSurelyNotSent(error: unknown): boolean {
  if (isUserRejection(error)) return true;
  let current = error as { code?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; depth < 10 && current; depth++) {
    if (typeof current.code === "number" && REFUSAL_CODES.has(current.code)) return true;
    current = current.cause as typeof current;
  }
  return false;
}

/** The text of RUN_NOT_SAVED when the saved runs are there but can't be read: then storage isn't full. */
export const RUNS_UNREADABLE =
  "Your saved runs couldn't be read, so nothing was sent. Check that your browser lets this site store data, then try again.";

/**
 * Get user-friendly error message from error code
 * @param code - Error code
 * @returns User-friendly message
 */
export function getErrorMessage(code: ErrorCode): [string, string] {
  return ERROR_MESSAGES[code] || ERROR_MESSAGES[ERROR_CODES.UNEXPECTED_ERROR];
}

/**
 * Create a TransactionError from an unknown error
 * @param error - Error object
 * @param defaultCode - Default error code if cannot be determined
 * @returns Transaction error object
 */
export function createTransactionError(
  error: unknown,
  defaultCode: ErrorCode = ERROR_CODES.UNEXPECTED_ERROR,
): TransactionError {
  const errMessage = error instanceof Error ? error.message : String(error);

  // Attempt to extract error code from message
  let code: ErrorCode = defaultCode;
  let recoverable = true;

  const messageIncludes = (str: string) => errMessage.toLowerCase().includes(str.toLowerCase());

  const errName = (error as { name?: string } | null | undefined)?.name;
  const errReason = (error as { reason?: unknown } | null | undefined)?.reason;
  if (errName === "GasFundingRequired") code = ERROR_CODES.GAS_FUNDING_REQUIRED;
  else if (errName === "QuoteDriftError" && errReason === "settler-changed") {
    // The plan names a Settler the registry no longer points at: retrying the
    // step pauses again until the user plans again.
    code = ERROR_CODES.PLAN_OUTDATED;
    recoverable = false;
  } else if (errName === "RouteLegConflictError") {
    // A fresh search made two legs of an atomic step route through each other's input. Retrying
    // re-searches into the same cycle; planning again splits the legs into separate steps.
    code = ERROR_CODES.PLAN_OUTDATED;
    recoverable = false;
  } else if (errName === "PaymentShortfallError") {
    // Before "PlanningError", which its message also contains.
    code = ERROR_CODES.PAYMENT_SHORTFALL;
  } else if (errName === "PaymentUncertainError") {
    code = ERROR_CODES.PAYMENT_UNCERTAIN;
  } else if (errName === "InsufficientInputBalanceError") {
    code = ERROR_CODES.INSUFFICIENT_INPUT_BALANCE;
  } else if (errName === "NonceIgnoredError") {
    code = ERROR_CODES.NONCE_IGNORED;
  } else if (errName === "EarlierSendOpenError") {
    code = ERROR_CODES.EARLIER_SEND_OPEN;
  } else if (errName === "WouldCancelError") {
    code = ERROR_CODES.WOULD_CANCEL_EARLIER;
  } else if (errName === "SendsUnreadableError") {
    code = ERROR_CODES.EARLIER_SENDS_UNREADABLE;
  } else if (errName === "EarlierSendLandedError") {
    code = ERROR_CODES.EARLIER_SEND_LANDED;
  } else if (errName === "NotFinalError") {
    code = ERROR_CODES.NOT_FINAL;
  } else if (errName === "SendUncertainError" || error instanceof SendUncertainError) {
    code = ERROR_CODES.SEND_UNCERTAIN;
  } else if (errName === "RunNotSavedError") {
    code = ERROR_CODES.RUN_NOT_SAVED;
  } else if (errName === "SafeQueueBlockedError") {
    code = ERROR_CODES.SAFE_QUEUE_BLOCKED;
  } else if (errName === "SafeSignatureRefusedError") {
    code = ERROR_CODES.SAFE_SIGNATURE_REFUSED;
  } else if (errName === "TransactionNotBroadcastError") {
    code = ERROR_CODES.TX_NOT_BROADCAST;
  } else if (messageIncludes("USER_REJECTED") || messageIncludes("user rejected")) {
    code = ERROR_CODES.USER_REJECTED;
  } else if (messageIncludes("INSUFFICIENT_GAS") || messageIncludes("insufficient funds")) {
    code = ERROR_CODES.INSUFFICIENT_GAS;
  } else if (
    messageIncludes("SLIPPAGE_EXCEEDED") ||
    messageIncludes("slippage") ||
    messageIncludes("below the quoted minimum") // Delora pre-flight delivery shortfall
  ) {
    code = ERROR_CODES.SLIPPAGE_EXCEEDED;
  } else if (messageIncludes("Swap simulation reverted") || messageIncludes("Route simulation reverted")) {
    // Pre-flight revert from a venue on the route (Delora's, or a Settler
    // route's); a fresh quote may route around it. Checked before RPC_ERROR so
    // revert text mentioning "network" is not misread as a connection issue.
    code = ERROR_CODES.SWAP_ROUTE_FAILED;
  } else if (
    messageIncludes("RPC_ERROR") ||
    messageIncludes("JSON-RPC") ||
    messageIncludes("rpc error") ||
    messageIncludes("network")
  ) {
    code = ERROR_CODES.RPC_ERROR;
  } else if (messageIncludes("ATTESTATION_TIMEOUT")) {
    code = ERROR_CODES.ATTESTATION_TIMEOUT;
  } else if (messageIncludes("OMNIBRIDGE_TIMEOUT")) {
    code = ERROR_CODES.OMNIBRIDGE_TIMEOUT;
  } else if (messageIncludes("GAS_TOPUP_TIMEOUT")) {
    code = ERROR_CODES.GAS_TOPUP_TIMEOUT;
  } else if (messageIncludes("SafeConfirmationTimeoutError")) {
    code = ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT;
  } else if (messageIncludes("SafeTxSupersededError")) {
    code = ERROR_CODES.SAFE_TX_SUPERSEDED;
  } else if (messageIncludes("SafeNotOwnerError")) {
    code = ERROR_CODES.SAFE_NOT_OWNER;
    recoverable = false; // Reconnecting as an owner is required, not a retry
  } else if (messageIncludes("SafeNotDeployedError")) {
    code = ERROR_CODES.SAFE_NOT_DEPLOYED;
    recoverable = false;
  } else if (messageIncludes("SmartAccountNotDeployedError")) {
    code = ERROR_CODES.SMART_ACCOUNT_NOT_DEPLOYED;
    recoverable = false;
  } else if (messageIncludes("BundleNotConfirmedError")) {
    code = ERROR_CODES.BUNDLE_NOT_CONFIRMED;
  } else if (messageIncludes("SafeServiceError")) {
    code = ERROR_CODES.SAFE_SERVICE_ERROR;
  } else if (messageIncludes("TIMEOUT") || messageIncludes("timed out")) {
    code = ERROR_CODES.TIMEOUT;
  } else if (messageIncludes("PlanningError")) {
    code = ERROR_CODES.PLANNING_ERROR;
  } else if (messageIncludes("UnsupportedRouteError")) {
    code = ERROR_CODES.UNSUPPORTED_ROUTE;
    recoverable = false; // Cannot recover from unsupported routes
  } else if (messageIncludes("ExternalAPIError")) {
    code = ERROR_CODES.EXTERNAL_API_ERROR;
  } else if (messageIncludes("ExecutionError")) {
    code = ERROR_CODES.EXECUTION_ERROR;
  }

  // Log unmatched errors to help debug error detection
  if (code === ERROR_CODES.UNEXPECTED_ERROR) {
    console.error("[Error Detection] Unmatched error:", {
      errorType: error?.constructor?.name,
      message: errMessage,
      fullError: error,
      assignedCode: code,
    });
  }

  const { text: ownText, inSafe } = error instanceof GateQuestionError ? error.wording : {};
  const isWaiting = error instanceof SendUncertainError && error.isWaiting && WAITING_TEXTS[code] !== undefined;
  const paidBefore = error instanceof EarlierSendLandedError ? error.paidBefore : [];
  const landed = error instanceof EarlierSendLandedError ? manyOf(error.found) : undefined;
  const landedText: [string, string] | undefined =
    landed === undefined
      ? undefined
      : [
          `${landed} earlier transactions went through after all`,
          "They spent some of the same tokens, so check what you still want to send before you go on. Nothing new was sent.",
        ];
  const text = paidBefore.length > 0 ? ALREADY_PAID_TEXT : (landedText ?? (isWaiting ? WAITING_TEXTS[code] : ownText));
  const [title, message] = text ?? getErrorMessage(code);
  const missing = code === ERROR_CODES.PAYMENT_SHORTFALL ? (error as { missing?: unknown }).missing : undefined;

  return {
    code,
    title,
    message:
      code === ERROR_CODES.GAS_FUNDING_REQUIRED
        ? errMessage
        : code === ERROR_CODES.GAS_TOPUP_TIMEOUT && errMessage.startsWith("GAS_TOPUP_TIMEOUT: Still short")
          ? errMessage.slice("GAS_TOPUP_TIMEOUT: ".length)
          : message,
    details: error,
    recoverable,
    timestamp: Date.now(),
    ...(typeof missing === "bigint" ? { missing } : {}),
    ...(isWaiting ? { isWaiting: true as const } : {}),
    ...(error instanceof SendUncertainError
      ? {
          sends: error.sends,
          ...(error.isRepeated ? { isRepeated: true as const } : {}),
          ...(error.isPartUnknown ? { isPartUnknown: true as const } : {}),
        }
      : {}),
    ...(error instanceof EarlierSendLandedError
      ? {
          sends: error.found.map(({ id }) => id),
          ...(paidBefore.length > 0 ? { paidBefore } : { landed: error.found }),
        }
      : {}),
    ...(error instanceof GateQuestionError
      ? {
          sends: error.sends,
          ...(error.areUntraceable ? { areUntraceable: true as const } : {}),
          ...(inSafe ? { inSafe } : {}),
        }
      : {}),
  };
}

/** What planning says about these is about a service, and nothing the person can use. */
const SERVICE_ERRORS = new Set<string>([ERROR_CODES.EXTERNAL_API_ERROR, ERROR_CODES.RPC_ERROR, ERROR_CODES.TIMEOUT]);

/** Why there is no plan: the first sentence is the title, and what to do about it the text. */
export function planErrorText(error: string): { title: string; message?: string } {
  const failed = "We couldn't make a plan";
  const name = /^(\w+Error):\s*/.exec(error);
  // Libraries put requests and stack traces on the lines after the first.
  const text = error
    .slice(name?.[0].length ?? 0)
    .split("\n")[0]
    .trim();
  const isOurs = name !== null && name[1] !== "ExternalAPIError";
  if (!isOurs && SERVICE_ERRORS.has(createTransactionError(new Error(error)).code))
    return { title: failed, message: "A service didn't answer. Try again in a moment." };
  if (!text) return { title: failed };
  const [, first, rest] = /^(.+?[.!?])\s+(\S.*)$/.exec(text) ?? [null, text, undefined];
  if (first.length > 90) return { title: failed, message: text };
  return { title: first.replace(/\.$/, ""), message: rest };
}

/** These stop before anything is sent, and the person can go on after them. */
const QUESTIONS = new Set<string>([
  ERROR_CODES.EARLIER_SEND_OPEN,
  ERROR_CODES.WOULD_CANCEL_EARLIER,
  ERROR_CODES.EARLIER_SENDS_UNREADABLE,
  ERROR_CODES.EARLIER_SEND_LANDED,
]);
export const isQuestion = (error: TransactionError | undefined): boolean => QUESTIONS.has(error?.code ?? "");

/** These stop because nobody can tell what became of what the step itself sent. */
const UNSURE = new Set<string>([ERROR_CODES.SEND_UNCERTAIN, ERROR_CODES.NONCE_IGNORED, ERROR_CODES.PAYMENT_UNCERTAIN]);

/** What "Continue anyway" answers to such a question, or with `forget` that these aren't in the wallet. */
export const answerTo = (error: TransactionError | undefined, forget = false): GoOnAnyway => ({
  sends: error?.sends ?? [],
  ...(forget ? { forget } : {}),
  ...(error?.paidBefore ? { paidBefore: error.paidBefore } : {}),
  ...(error?.landed ? { landed: error.landed } : {}),
  ...(error?.sendAgain ? { sendAgain: error.sendAgain } : {}),
  ...(UNSURE.has(error?.code ?? "") ? { sends: [], sendAgain: error?.sends ?? [] } : {}),
  ...(error?.code === ERROR_CODES.WOULD_CANCEL_EARLIER ? { isReplacing: true } : {}),
  ...(error?.code === ERROR_CODES.EARLIER_SENDS_UNREADABLE ? { isIncomplete: true } : {}),
});
