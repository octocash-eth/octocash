// @vitest-environment node
import { hash, onChain, request, safePayment, waitingRun, YOU } from "test/safe-records";
import { describe, expect, test } from "vitest";
import { withKeptMoney } from "./payment-topup";
import { runOutcome } from "./run-outcome";
import { approvedHashSignature } from "./safe";
import { lastTryText, type SafeRequest, type SafeWait, safeRequestOf, safeWaitFrom } from "./safe-wait";
import { ERROR_CODES, type ErrorCode } from "./types";

const waits: SafeWait[] = [
  { kind: "ready" },
  { kind: "ready", isRefused: true },
  { kind: "executed" },
  { kind: "failed" },
  { kind: "replaced" },
  { kind: "unsure" },
  { kind: "not-in-queue" },
  { kind: "unreachable", signed: [] },
];
const BEFORE_SENDING: ErrorCode[] = [
  "USER_REJECTED",
  "SAFE_QUEUE_BLOCKED",
  "INSUFFICIENT_GAS",
  "INSUFFICIENT_INPUT_BALANCE",
  "SLIPPAGE_EXCEEDED",
  "SWAP_ROUTE_FAILED",
  "TX_NOT_BROADCAST",
];
/** With these it stopped before the page looked, so the state on screen is what is new. */
const isState = (wait: SafeWait, code: ErrorCode) =>
  code === ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT ||
  (code === ERROR_CODES.SAFE_SIGNATURE_REFUSED && (wait.kind !== "ready" || wait.isRefused === true)) ||
  (code === ERROR_CODES.SAFE_TX_SUPERSEDED && (wait.kind === "replaced" || wait.kind === "failed")) ||
  // Someone else executed it after the last try couldn't send it.
  (wait.kind === "executed" && BEFORE_SENDING.includes(code));

describe("why the last try stopped", () => {
  test.each(waits)("$kind: every stop has a reason, unless the state says it", (wait) => {
    for (const code of Object.values(ERROR_CODES)) {
      expect({ code, isSaid: lastTryText(wait, code) === null }).toEqual({ code, isSaid: isState(wait, code) });
    }
  });

  test("while only others can go on there is nothing to say about it", () => {
    for (const kind of ["checking", "not-owner", "blocked"] as const) {
      expect(lastTryText({ kind }, ERROR_CODES.EXTERNAL_API_ERROR)).toBeNull();
    }
    expect(lastTryText({ kind: "waiting", missing: 1, owners: [] }, ERROR_CODES.USER_REJECTED)).toBeNull();
    expect(lastTryText({ kind: "ready" }, undefined)).toBeNull();
  });
});

test("its number was used, but what our wallet sent is valid at any number: nobody can tell, until it is proven over", () => {
  const state = waitingRun(
    { confirmations: [{ owner: YOU, signature: approvedHashSignature(YOU) }] },
    ERROR_CODES.SEND_UNCERTAIN,
  );
  const attempt = { nonce: 5, startedAt: 1, sent: [{ hash: hash(40), isFinalCall: true }] };
  state.plan = state.plan.map((step) => (step.status === "failed" ? { ...step, attempt } : step));
  const facts = { info: onChain({ nonce: 8 }), service: null, execution: { kind: "none" as const } };
  const kindOf = (run: typeof state) => safeWaitFrom(safeRequestOf(run) as SafeRequest, facts, [YOU])?.kind;
  expect(kindOf(state)).toBe("unsure");
  const proposals = { swaps: request({ ...state.metadata?.safe?.proposals?.swaps, outcome: "replaced" }) };
  expect(kindOf({ ...state, metadata: { safe: { proposals } } })).toBe("replaced");
});

test("a payment whose request certainly did nothing can be kept, and wasn't sent; without that proof it can't", () => {
  const code = ERROR_CODES.SAFE_TX_SUPERSEDED;
  const kept = withKeptMoney(safePayment({ status: "superseded", outcome: "replaced" }, code));
  expect(kept && runOutcome(kept).payment?.fate).toBe("not-sent");
  expect(withKeptMoney(safePayment({ status: "superseded" }, code))).toBeNull();
});
