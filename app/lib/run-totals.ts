import { formatUnits, zeroAddress } from "viem";
import { runOutcome, type StepOutcome } from "./run-outcome";
import { priceKey, WAIT_STEPS } from "./run-record";
import { runScope } from "./run-scope";
import { consolidateTokenAmounts, formatAdaptiveAmount, getChainName } from "./tokens";
import type { ConsolidationState, TokenAmount, TransactionStep } from "./types";

/** In USD, with the prices saved in the state. Undefined when a needed price is missing, or when it isn't certain. */
export interface RunTotals {
  /** Without the native coin that is kept back for gas: that is in the network fees. */
  usedUsd?: number;
  receivedUsd?: number;
  /** Stayed where it was, or moved but didn't arrive because a later step was skipped. */
  notMovedUsd?: number;
  /** Of a payment that is done or will run: what stays in the wallet that gathered the money. */
  staysUsd?: number;
  /** used − not moved − received (− what stays, for a payment). Negative when prices moved in the person's favor. */
  feesAndPriceUsd?: number;
  /** Gas, as estimated when planning. Paid on top of the amounts. */
  networkFeesUsd?: number;
}

/** How to call whoever gets the tokens. */
export function receiverTitle(state: ConsolidationState, tense: "will" | "did"): string {
  const verb = tense === "will" ? "receive" : "received";
  if (state.payment) return tense === "will" ? "They receive exactly" : "They received";
  const scope = runScope(state);
  const { walletAddress, railgunAddress } = state.destinationToken;
  if (scope.kind === "safe" && !railgunAddress && walletAddress.toLowerCase() === scope.safe.toLowerCase()) {
    return tense === "will" ? "This Safe receives" : "This Safe received";
  }
  if (state.destinationIsOwn) return `You ${verb}`;
  const third = tense === "will" ? "receives" : verb;
  if (state.destinationToken.railgunAddress) return `The Railgun address ${third}`;
  // Older records don't say whose wallet it was.
  return state.destinationIsOwn === false ? `The external wallet ${third}` : `The destination ${third}`;
}

/** How to call what goes in. */
export function usedTitle(state: ConsolidationState, tense: "will" | "did"): string {
  if (runScope(state).kind === "safe") return tense === "will" ? "From this Safe" : "Used from this Safe";
  return tense === "will" ? "You use" : "You used";
}

/** How to call what a payment leaves with the person. */
export function keptTitle(state: ConsolidationState, tense: "will" | "did"): string {
  if (runScope(state).kind === "safe") return tense === "will" ? "Stays in this Safe" : "Stayed in this Safe";
  return tense === "will" ? "You keep" : "You kept";
}

/** USD value of an amount, with the prices saved in the state. Without any, not even nothing has a value. */
export function usdValue(state: ConsolidationState, token: TokenAmount): number | undefined {
  const prices = state.prices ?? {};
  if (token.amount === 0n) return Object.keys(prices).length > 0 ? 0 : undefined;
  const price = prices[priceKey(token)];
  return price === undefined ? undefined : Number(formatUnits(token.amount, token.decimals)) * price;
}

/** Undefined when one of them is. */
function sum(values: (number | undefined)[]): number | undefined {
  return values.reduce((total, value) => (total === undefined || value === undefined ? undefined : total + value), 0);
}

/** The estimated gas of a step in USD. Undefined without a price or an estimate, 0 for a step that only waits. */
export function stepFeeUsd(state: ConsolidationState, step: TransactionStep): number | undefined {
  if (WAIT_STEPS.has(step.type)) return 0;
  const price = state.prices?.[priceKey({ chainId: step.chainId, token: zeroAddress })];
  if (price === undefined || !step.estimatedGas) return undefined;
  return Number(formatUnits(step.estimatedGas.gasCostWei, 18)) * price;
}

/** All inputs of a step that takes one kind of token. */
function totalInput(step: TransactionStep): TokenAmount {
  return { ...step.inputTokens[0], amount: step.inputTokens.reduce((total, { amount }) => total + amount, 0n) };
}

export function runTotals(state: ConsolidationState): RunTotals {
  const { steps, sources, received, leftovers, payment } = runOutcome(state);
  const usedUsd = sum(
    sources.map(({ token, forFees, forFeesElsewhere }) =>
      usdValue(state, { ...token, amount: token.amount - forFees - forFeesElsewhere }),
    ),
  );
  const receivedUsd =
    received.certainty === "exact"
      ? usdValue(state, { ...state.destinationToken, amount: received.amount })
      : undefined;
  const isSure = leftovers.every(({ kind }) => kind !== "unsure" && kind !== "short");
  const notMovedUsd = sum(
    leftovers
      .filter(({ kind }) => kind !== "unsure" && kind !== "short")
      .map(({ token, isAmountUnknown }) => (isAmountUnknown ? undefined : usdValue(state, token))),
  );
  // What a payment gathered beyond its amount stays in the wallet that gathered it. One that wasn't sent left all of it
  // there, and that is among what didn't move on.
  const isPaying = payment !== undefined && (payment.fate === "done" || payment.fate === "open");
  const staysUsd =
    isPaying && payment.stays !== undefined
      ? usdValue(state, { ...payment.step.outputToken, amount: payment.stays })
      : undefined;
  // A native payment's fee comes out of what was gathered; it is counted once, in the network fees.
  const paymentFeeUsd =
    isPaying && payment.step.outputToken.token === zeroAddress ? stepFeeUsd(state, payment.step) : 0;
  const isKnown =
    isSure &&
    usedUsd !== undefined &&
    receivedUsd !== undefined &&
    notMovedUsd !== undefined &&
    paymentFeeUsd !== undefined &&
    (!isPaying || staysUsd !== undefined);
  const paying = [...steps.values()].filter(({ paysGas }) => paysGas);
  return {
    usedUsd,
    receivedUsd,
    notMovedUsd,
    staysUsd,
    feesAndPriceUsd: isKnown ? usedUsd - notMovedUsd - receivedUsd - (staysUsd ?? 0) - paymentFeeUsd : undefined,
    // Gas may have been paid for a step that may have been sent.
    networkFeesUsd: [...steps.values()].some(({ fate }) => fate === "unsure")
      ? undefined
      : sum(paying.map(({ step }) => stepFeeUsd(state, step))),
  };
}

/** What one step gives less than it takes in, at market prices. */
export interface StepCost {
  /** Null for what no step explains, such as a step whose tokens have no price. */
  step: TransactionStep | null;
  usd: number;
  /** Of what went into the step. */
  share?: number;
}

/** {@link RunTotals.feesAndPriceUsd}, divided over the steps. Less than a cent is left out. Empty when it can't be told. */
export function stepCosts(state: ConsolidationState): StepCost[] {
  const { feesAndPriceUsd } = runTotals(state);
  if (feesAndPriceUsd === undefined) return [];
  const costs: StepCost[] = [];
  let rest = feesAndPriceUsd;
  for (const { fate, step, areInputsKnown, isOutputKnown } of runOutcome(state).steps.values()) {
    if ((fate !== "done" && fate !== "open") || !areInputsKnown || !isOutputKnown) continue;
    if (WAIT_STEPS.has(step.type) || step.type === "transfer" || step.type === "gas-topup") continue;
    const takes = sum(step.inputTokens.map((token) => usdValue(state, token)));
    const gives = usdValue(state, step.outputToken);
    if (takes === undefined || gives === undefined || takes <= 0) continue;
    const usd = takes - gives;
    rest -= usd;
    if (Math.abs(usd) >= 0.005) costs.push({ step, usd, share: usd / takes });
  }
  if (costs.length === 0) return [];
  return Math.abs(rest) >= 0.005 ? [...costs, { step: null, usd: rest }] : costs;
}

// ---------------------------------------------------------------------------
// What a step does, in words
// ---------------------------------------------------------------------------

export type StepTense = "will" | "doing" | "did";
export type StepWord =
  | string
  /** `exact`: every decimal, as a payment's amount is shown everywhere. */
  | { token: TokenAmount; exact?: true }
  | { symbol: TokenAmount }
  | { address: string }
  | { chainId: number };

/** "0.8421 ETH". Without trailing zeros, for running text, unless `minDecimals` asks for them. */
export function tokenText(token: TokenAmount, minDecimals = 0): string {
  return `${formatAdaptiveAmount(Number(formatUnits(token.amount, token.decimals)), minDecimals)} ${token.symbol}`;
}

const VERBS: Record<TransactionStep["type"], [will: string, doing: string, did: string]> = {
  swap: ["Swap", "Swapping", "Swapped"],
  route: ["Swap", "Swapping", "Swapped"],
  bridge: ["Bridge", "Bridging", "Bridged"],
  "gnosis-bridge": ["Bridge", "Bridging", "Bridged"],
  attestation: ["Wait for attestation", "Waiting for attestation", "Waited for attestation"],
  "gnosis-wait": ["Wait for the Omnibridge", "Waiting for the Omnibridge", "Waited for the Omnibridge"],
  claim: ["Claim", "Claiming", "Claimed"],
  "gnosis-claim": ["Claim", "Claiming", "Claimed"],
  transfer: ["Send", "Sending", "Sent"],
  shield: ["Shield", "Shielding", "Shielded"],
  "gas-topup": ["Top up gas with", "Topping up gas with", "Topped up gas with"],
  "gas-topup-wait": ["Wait for gas", "Waiting for gas", "Enough gas available"],
};

/** "a + b + c" */
const plus = (words: StepWord[]): StepWord[] => words.flatMap((word, index) => (index === 0 ? [word] : ["+", word]));

/** What a step does, and where. In parts, so that the page can put icons in between. Amounts that aren't known are left out. */
export function stepWords(
  { step, areInputsKnown, isOutputKnown }: Pick<StepOutcome, "step" | "areInputsKnown" | "isOutputKnown">,
  tense: StepTense,
): { what: StepWord[]; where: StepWord[] } {
  const form = { will: 0, doing: 1, did: 2 }[tense];
  const verb = VERBS[step.type]?.[form] ?? "Transaction";
  const here: StepWord[] = ["on", { chainId: step.chainId }];
  const across = (chainId: number): StepWord[] => ["from", { chainId: step.chainId }, "to", { chainId }];
  // Entries of one token, such as what a wallet held and what was swapped into it, are one amount.
  const inputWord = (token: TokenAmount): StepWord => (areInputsKnown ? { token } : { symbol: token });
  const output: StepWord = isOutputKnown ? { token: step.outputToken } : { symbol: step.outputToken };
  const inputs = plus(consolidateTokenAmounts(step.inputTokens).map(inputWord));
  const gasChains = plus(
    [...new Set((step.gasTopUpDestinations ?? []).map(({ chainId }) => chainId))].map((chainId) => ({ chainId })),
  );

  switch (step.type) {
    case "swap":
    case "route":
      if (step.route?.ending?.kind === "burn") {
        const bridge = ["and bridge", "and bridging", "and bridged"][form];
        return {
          what: [verb, ...inputs, bridge, output],
          where: across(step.route.ending.destinationChainId),
        };
      }
      return { what: [verb, ...inputs, "to", { symbol: step.outputToken }], where: here };
    case "bridge":
    case "gnosis-bridge":
      return { what: [verb, inputWord(totalInput(step))], where: across(step.outputToken.chainId) };
    case "claim":
    case "gnosis-claim":
      return { what: [verb, output], where: here };
    case "transfer":
      // A payment sends its fixed amount, whatever it takes in.
      if (step.exactAmount !== undefined) {
        return {
          what: [
            verb,
            { token: { ...step.outputToken, amount: step.exactAmount }, exact: true },
            "to",
            { address: step.outputToken.walletAddress },
          ],
          where: here,
        };
      }
      return {
        what: [verb, inputWord(totalInput(step)), "to", { address: step.outputToken.walletAddress }],
        where: here,
      };
    case "shield":
      return { what: [verb, inputWord(totalInput(step)), "into Railgun"], where: here };
    case "gas-topup":
      if (tense === "did" && totalInput(step).amount === 0n)
        return { what: ["Already funded"], where: ["on", ...gasChains] };
      if (step.gasFunding && tense !== "did")
        return {
          what: [tense === "will" ? "Top up gas" : "Topping up gas"],
          where:
            step.chainId === step.gasTopUpDestinations?.[0]?.chainId
              ? here
              : ["from", { chainId: step.chainId }, "to", ...gasChains],
        };
      return {
        what: [verb, inputWord(totalInput(step))],
        where: ["from", { chainId: step.chainId }, "to", ...gasChains],
      };
    case "gas-topup-wait":
      return { what: [verb], where: ["on", ...gasChains] };
    default:
      return { what: [verb], where: here };
  }
}

/** A step as a line of a sum: "Swap GNO on Gnosis". */
export function costLabel(step: TransactionStep): string {
  const from = getChainName(step.chainId);
  const symbols = [...new Set(step.inputTokens.map(({ symbol }) => symbol ?? "tokens"))];
  const tokens = symbols.length > 3 ? `${symbols.length} tokens` : symbols.join(" + ");
  if (step.type === "swap" || step.type === "route") {
    return step.route?.ending?.kind === "burn" ? `Swap ${tokens} and bridge from ${from}` : `Swap ${tokens} on ${from}`;
  }
  if (step.type === "bridge" || step.type === "gnosis-bridge")
    return `Bridge from ${from} to ${getChainName(step.outputToken.chainId)}`;
  if (step.type === "shield") return "Shield into Railgun";
  return `${VERBS[step.type]?.[0] ?? "Transaction"} on ${from}`;
}

/** What is going on now, in a few words: the step that executes, else the next one is being prepared. */
export function currentPhase(state: ConsolidationState): string {
  const step = state.plan.find(({ status }) => status === "executing");
  return step ? stepPhase(step) : "Preparing the next step";
}

/** What is going on while this step runs: "Swapping and bridging". */
export function stepPhase(step: TransactionStep): string {
  if (step.type === "route" && step.route?.ending?.kind === "burn") return "Swapping and bridging";
  if (step.type === "gas-topup") return "Topping up gas";
  return VERBS[step.type]?.[1] ?? "Consolidating";
}
