import { isAddress } from "viem";
import type { ConsolidationState, StepStatus, TransactionStep } from "./types";

// Whether a saved record can be shown. It comes from localStorage, so anything can be missing or damaged. Every version
// saved whole tokens and steps; what older ones lack are optional fields, and the inputs of waits and claims.

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const STATES = new Set<unknown>(["planning", "ready", "executing", "paused", "completed", "partial"]);
const STEP_STATES = new Set<unknown>(["pending", "executing", "success", "failed", "skipped"] satisfies StepStatus[]);

export const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null;
const isText: Check = (value) => typeof value === "string";
const isBigint: Check = (value) => typeof value === "bigint";
const isChainId: Check = (value) => Number.isInteger(value);
const isWalletOrToken: Check = (value) => typeof value === "string" && isAddress(value, { strict: false });
const isDecimals: Check = (value) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 255;
const isTime: Check = (value) => typeof value === "number" && !Number.isNaN(new Date(value).getTime());
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);

/** A destination has no amount. */
const isDestination: Check = (value) =>
  isObject(value) &&
  isText(value.symbol) &&
  isDecimals(value.decimals) &&
  isChainId(value.chainId) &&
  isWalletOrToken(value.token) &&
  isWalletOrToken(value.walletAddress) &&
  optional(isText)(value.name) &&
  optional(isText)(value.railgunAddress);
const isToken: Check = (value) => isObject(value) && isDestination(value) && isBigint(value.amount);

// Invalid paid amounts are handled as unknown by the executor. Keep the
// record and its hashes so recovery can still rule out a second transfer.
const isDelivery: Check = (value) =>
  isObject(value) &&
  optional(isText)(value.stepId) &&
  optional((wei) => typeof wei === "string" && /^[1-9]\d{0,77}$/.test(wei))(value.requiredBalanceWei);
const isAttempt: Check = (value) =>
  isObject(value) && listOf(isObject)(value.sent) && optional(listOf(isObject))(value.earlier);
const isFunding: Check = (value) =>
  isObject(value) &&
  [
    "maxDepositWei",
    "expectedWei",
    "requiredBalanceWei",
    "destinationGasUnits",
    "destinationNativeWei",
    "sourceGasUnits",
    "sourceNativeWei",
  ].every((key) => typeof value[key] === "string" && /^\d{1,78}$/.test(value[key])) &&
  typeof value.minimumApplied === "boolean" &&
  Number.isFinite(value.estimatedProviderCostUsd);
const areTries: Check = optional(listOf((each) => isObject(each) && listOf(isText)(each.hashes)));
const isStep: Check = (value) =>
  isObject(value) &&
  isText(value.id) &&
  isText(value.type) &&
  STEP_STATES.has(value.status) &&
  isChainId(value.chainId) &&
  // Attestations and claims of the first version were saved without inputs.
  listOf(isToken)(value.inputTokens) &&
  isToken(value.outputToken) &&
  optional(isBigint)(value.exactAmount) &&
  optional(isBigint)(value.uncutOutput) &&
  optional(isText)(value.transactionHash) &&
  optional(isAttempt)(value.attempt) &&
  optional(isFunding)(value.gasFunding) &&
  areTries(value.earlierTries) &&
  optional(listOf(isObject))(value.gasTopUpDestinations);
const isResult: Check = (value) =>
  isObject(value) &&
  optional(isText)(value.transactionHash) &&
  optional((output) => isObject(output) && isBigint(output.amount))(value.actualOutput);
const isPayment: Check = (value) =>
  isObject(value) && isWalletOrToken(value.recipient) && isBigint(value.amount) && areTries(value.earlierTries);

/** The same value without the fields that are null, also deeper. The very same when there are none. */
function withoutNulls<T>(value: T): T {
  if (Array.isArray(value)) {
    const items = value.map(withoutNulls);
    return items.some((item, index) => !Object.is(item, value[index])) ? (items as T) : value;
  }
  if (!isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
  let copy: Fields | undefined;
  for (const [key, field] of Object.entries(value)) {
    // Can hold anything, and isn't shown.
    if (key === "details") continue;
    const clean = withoutNulls(field);
    if (field !== null && Object.is(clean, field)) continue;
    copy ??= { ...value };
    if (field === null) delete copy[key];
    else copy[key] = clean;
  }
  return (copy ?? value) as T;
}

/**
 * The record with what the history page needs of it checked. A field that is null counts as missing, so one that is
 * optional doesn't matter. Throws when something is missing or damaged, and says what.
 */
export function checkedRecord(saved: ConsolidationState): ConsolidationState {
  const state = withoutNulls(saved);
  const need = (isFine: boolean, what: string) => {
    if (!isFine) throw new Error(`Missing or damaged: ${what}`);
  };
  need(isObject(state) && isText(state.id), "the id");
  need(isTime(state.updatedAt), "the date");
  need(STATES.has(state.status), "the status");
  need(listOf(isToken)(state.sourceTokens), "a source token");
  need(isDestination(state.destinationToken), "the destination token");
  need(listOf(isStep)(state.plan), "a step");
  need(isObject(state.results), "the results");
  need(
    state.plan.every(({ id }: TransactionStep) => optional(isResult)(state.results[id])),
    "the result of a step",
  );
  need(optional(listOf(isDelivery))(state.metadata?.gasRefuels), "gas delivery");
  need(optional(isPayment)(state.payment), "the payment");
  return state;
}

const named = new Set<unknown>();

/** Says in the console that a record isn't shown: once for each, however often the records are read. */
export function warnLeftOut(id: unknown, reason: unknown) {
  if (named.has(id)) return;
  named.add(id);
  console.warn(`[history] left out the record ${String(id)}`, reason);
}
