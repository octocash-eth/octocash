import type { Account, Address, Chain, Hex, HttpTransport, Log, WalletClient } from "viem";
import { assertBlockFinal } from "./finality";
import { type Mined, minedAs, noteBlock, openSends, updateSends } from "./open-sends";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import { readReceipt } from "./send-fate";
import type { SubmittedOutcome } from "./settle-submitted";
import { bundleKey, depositOrder, ONE_CALL, paysOnceAfterApproval, sendsOnePerItem, shownInLogs } from "./step-sends";
import type { ConsolidationState, SendCallsBundleRecord, TransactionStep } from "./types";

/**
 * What became of what a smart wallet sent.
 */

export async function settleBundle(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<SubmittedOutcome> {
  const interrupted = step.status === "executing";
  // The person was told, and chose to send it again.
  const accepted = !interrupted && (step.sendAgain !== undefined || step.attempt?.isUnasked === true);
  // The wallet was asked, and neither an id nor a rejection came back. A note is about a bundle that can be looked up.
  const isLost = step.attempt && !(step.attempt.isNote && state.metadata?.smart?.bundles?.[bundleKey(step)]);
  if (isLost && !accepted) return { kind: "uncertain" };

  if (step.type === "gas-topup" && sendsOnePerItem(step)) return settleDeposits(step, state, walletClient);

  const batchId = bundleKey(step);
  const bundle = state.metadata?.smart?.bundles?.[batchId];
  // A payment's attempt is saved before the wallet is asked and gives way to the bundle: with neither, nothing was asked.
  const neverAsked = step.exactAmount !== undefined && !step.attempt && !step.transactionHash;
  if (!bundle || bundle.chainId !== step.chainId) {
    return interrupted && !neverAsked ? { kind: "uncertain" } : { kind: "none" };
  }

  // Planning makes batches that go out at once, but a wallet can refuse that and send them one by one.
  const batch = bundle.stepIds.length > 1;
  // Earlier versions didn't save the number of calls.
  const callCount = bundle.callCount ?? (ONE_CALL.has(step.type) && !batch ? 1 : undefined);
  const approvalFirst = paysOnceAfterApproval(step) && !batch;

  // Once the person chose that. Never past something that is known to have moved money.
  const startOver = (): SubmittedOutcome => {
    if (!accepted) return { kind: "uncertain" };
    const { [batchId]: _, ...bundles } = state.metadata?.smart?.bundles ?? {};
    state.metadata = { ...state.metadata, smart: { bundles } };
    return { kind: "none" };
  };

  const { status, transactionHash } = await readBundle(batchId, bundle, state, walletClient);
  if (status === "pending") return { kind: "open" };
  if (status === "sent") return startOver();
  if (status === "failed") {
    const failed = transactionHash && (await readReceipt(step.chainId, transactionHash));
    if (failed && failed.blockNumber !== undefined) await assertBlockFinal(step.chainId, failed.blockNumber);
    // Calls before the failed one went through and may have paid: go on after those.
    if (!bundle.callIndex || approvalFirst) return { kind: "none" };
    return bundle.callKeys ? { kind: "open" } : { kind: "uncertain" };
  }
  if (!transactionHash) return { kind: "uncertain" };

  if (bundle.callIndex !== undefined) {
    if (callCount === undefined) {
      const isPayment = approvalFirst && bundle.callIndex > 0;
      if (!isPayment) {
        const approval = bundle.callIndex === 0 && (await onlyApproved(step, transactionHash, bundle.account));
        return approval ? startOver() : { kind: "uncertain" };
      }
    } else if (bundle.callIndex < callCount - 1) return { kind: "open" };
  }
  return { kind: "settled", hash: transactionHash };
}

async function onlyApproved(step: TransactionStep, hash: Hex, account: Address): Promise<boolean> {
  try {
    const receipt = await retryOnRateLimit(() => getPublicClient(step.chainId).getTransactionReceipt({ hash }));
    return receipt.status === "success" && shownInLogs(step, (receipt.logs ?? []) as Log[], account) === "approved";
  } catch {
    return false;
  }
}

/**
 * The bundle as the wallet knows it now, saved when it has an outcome. Stays
 * "sent" when the wallet doesn't know the id, or has no receipt for a success.
 */
async function readBundle(
  key: string,
  saved: SendCallsBundleRecord,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<{ status: SendCallsBundleRecord["status"] | "pending"; transactionHash?: Hex }> {
  const save = (record: SendCallsBundleRecord) => {
    state.metadata = {
      ...state.metadata,
      smart: { bundles: { ...state.metadata?.smart?.bundles, [key]: record } },
    };
    return record;
  };
  // Earlier versions also saved a success without receipts as failed, so ask the wallet again.
  const unproven = saved.status === "failed" && !saved.proven && !saved.transactionHash;
  const bundle = unproven ? save({ ...saved, status: "sent" }) : saved;
  if (bundle.status !== "sent") return bundle;
  if (!walletClient) return { status: "pending" };
  let status: SendCallsBundleRecord["status"] = "sent";
  let transactionHash: Hex | undefined;
  let mined: Mined | undefined;
  try {
    const found = await walletClient.getCallsStatus({ id: bundle.id });
    if (found.status === "pending") return { status: "pending" };
    const receipts = found.receipts ?? [];
    transactionHash = receipts.at(-1)?.transactionHash;
    if (transactionHash) noteBlock(transactionHash, receipts.at(-1));
    if (transactionHash) mined = minedAs(transactionHash, receipts.at(-1));
    if (found.status === "failure") status = "failed";
    else if (found.status === "success" && receipts.length > 0) {
      status = receipts.every((receipt) => receipt.status === "success") ? "confirmed" : "failed";
    }
  } catch (error) {
    console.warn(`[execution] the wallet doesn't know call bundle ${bundle.id}`, error);
  }
  if (status === "confirmed" && mined) {
    // The step itself only names its last transaction.
    const ids = openSends().filter((send) => send.runId === state.id && send.bundleId === bundle.id);
    updateSends(
      ids.map(({ id }) => id),
      (send) => ({ ...send, confirmed: mined }),
    );
  }
  if (status !== "sent") {
    save({ ...bundle, status, transactionHash, ...(status === "failed" ? { proven: true } : {}) });
  }
  return { status, transactionHash };
}

/**
 * Looks up each deposit of a smart wallet's top-up. A deposit without a bundle
 * was never sent: asking for one is saved as an attempt, which pauses first.
 */
async function settleDeposits(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<SubmittedOutcome> {
  let sent = false;
  for (const item of depositOrder(step).keys()) {
    const key = bundleKey(step, item);
    const bundle = state.metadata?.smart?.bundles?.[key];
    if (!bundle) continue;
    sent = true;
    const { status } = await readBundle(key, bundle, state, walletClient);
    if (status === "sent") return { kind: "uncertain" };
  }
  // Saved by a version that didn't record attempts, and closed before there was an id.
  if (!sent) return step.status === "executing" && !step.attempt ? { kind: "uncertain" } : { kind: "none" };
  return { kind: "open" };
}
