import type { ErrorCode, TransactionError } from "./types";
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
    "It may still be processing, retry to override the transaction.",
  ],
  [ERROR_CODES.TX_NOT_BROADCAST]: [
    "Transaction wasn't broadcast",
    "Your wallet signed the transaction, but it wasn't broadcast to the network. Please try again.",
  ],
  [ERROR_CODES.SEND_UNCERTAIN]: [
    "We can't tell if this was sent",
    "Check your wallet's activity. If the request is still open in your wallet, reject it first.",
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
}

/**
 * The payment may already have gone out, so it isn't sent again by itself: the person checks and decides.
 * A {@link SendUncertainError}, so everything that keeps an uncertain send from repeating applies to it too.
 */
export class PaymentUncertainError extends SendUncertainError {
  override name = "PaymentUncertainError";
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
  if (errName === "QuoteDriftError" && errReason === "settler-changed") {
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

  const [title, message] = getErrorMessage(code);
  const missing = code === ERROR_CODES.PAYMENT_SHORTFALL ? (error as { missing?: unknown }).missing : undefined;

  return {
    code,
    title,
    message,
    details: error,
    recoverable,
    timestamp: Date.now(),
    ...(typeof missing === "bigint" ? { missing } : {}),
  };
}
