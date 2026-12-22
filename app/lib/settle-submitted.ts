import type { Account, Chain, Hex, HttpTransport, WalletClient } from "viem";
import type { RetryHints } from "./send-calls";
import { settleBundle } from "./settle-bundle";
import { settleProposal } from "./settle-proposal";
import type { ConsolidationState, TransactionStep } from "./types";

/** What became of a Safe proposal or a smart-wallet bundle. */
export type SubmittedOutcome =
  | { kind: "settled"; hash: Hex } // on chain; use its receipt
  // Still waiting; go on to the send path, without balance checks. `isSendOver`: what our wallet sent for it did nothing
  // and never can. `retryHints`: that can still land, so a new one has to replace it.
  | { kind: "open"; isSendOver?: true; retryHints?: RetryHints }
  // Nothing submitted, or it verifiably failed. `isProven`: the chain shows that a Safe's request did nothing and never can.
  | { kind: "none"; isProven?: true; retryHints?: RetryHints }
  | { kind: "uncertain" }
  // Nobody can tell what became of it, and the person chose to send it again whatever that is: a new one goes out beside it.
  | { kind: "beside" };

/**
 * Looks up the Safe proposal or smart-wallet bundle of a step. Runs before any
 * balance check or quote: once it is executed the step's input is gone.
 * `walletClient` resolves bundle ids, which only the wallet itself knows.
 *
 * Saves what it finds on the record in `state`. Throws `SafeTxSupersededError`
 * when a request that other owners have can't be executed any more: they only get
 * a new one when the person asks for that, which `askAgain` says with the hash of the old one. With `isLook` nothing is
 * remembered outside `state`, since the run doesn't get to hear the answer.
 */
export async function settleSubmitted(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
  askAgain?: Hex,
  isLook = false,
): Promise<SubmittedOutcome> {
  return step.execution?.via === "safe"
    ? settleProposal(step, step.execution, state, askAgain, isLook)
    : settleBundle(step, state, walletClient);
}
