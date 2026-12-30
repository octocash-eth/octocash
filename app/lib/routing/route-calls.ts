import {
  type Address,
  type Call,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  type Log,
  pad,
  parseAbi,
  parseEventLogs,
  slice,
  zeroAddress,
} from "viem";
import { chainIdToDomain, tokenAddresses, tokenMessenger } from "~/data/cctp-contracts";
import {
  ALLOWANCE_HOLDER,
  LEGACY_SWAP_FEE_PPM,
  PINNED_SETTLER,
  SETTLER_NATIVE,
  SETTLER_ROUTE_CHAINS,
} from "~/data/settler";
import { SWAP_VENUES } from "~/data/swap-venues";
import { USDC } from "~/data/token-contracts";
import { finalityThresholdFor, getBridgeFee, getDestinationCaller, withMaxFeeBuffer } from "../cctp";
import { SLIPPAGE_LIMIT, simulateCallLogs, simulateSwapDelivery } from "../delora";
import { getPublicClient } from "../public-client";
import { buildERC20ApprovalCalls } from "../tokens";
import type { RouteStepData, TokenAmount, TransactionStep } from "../types";
import { afterFee, paysBeforeSwap } from "./route-fee";
import {
  allowanceHolderExecCalldata,
  burnAction,
  executeCalldata,
  feeAction,
  hopAction,
  sweepAction,
  transferFromAction,
  unwrapAction,
  wrapAction,
} from "./settler-actions";
import type { QuotedHop } from "./types";

const PULL_DEADLINE_SECONDS = 30 * 60;
// Burns go out at fast finality, like every other CCTP burn in cctp.ts.
const BURN_TRANSFER_TYPE = "fast";

const BPS_DENOM = 10_000n;
const SLIPPAGE_BPS = BigInt(Math.round(SLIPPAGE_LIMIT * 10_000));
const withSlippage = (x: bigint): bigint => (x * (BPS_DENOM - SLIPPAGE_BPS)) / BPS_DENOM;

const isNative = (token: Address): boolean =>
  isAddressEqual(token, zeroAddress) || isAddressEqual(token, SETTLER_NATIVE);

const depositForBurnEvent = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);

async function liveBalance(chainId: number, token: Address, owner: Address): Promise<bigint> {
  const client = getPublicClient(chainId);
  if (isNative(token)) return client.getBalance({ address: owner });
  return client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
}

/**
 * Two legs of an atomic route step each route through the other's input token, so no order keeps
 * every leg's input to itself. `tokens` are the conflicting legs' input tokens.
 */
export class RouteLegConflictError extends Error {
  override name = "RouteLegConflictError" as const;
  readonly tokens: Address[];
  constructor(tokens: Address[]) {
    super(`Atomic route legs route through each other's input tokens (${tokens.join(", ")}); split them`);
    this.tokens = tokens;
  }
}

/** The token a leg's input sits in inside Settler before the swaps run (native for native legs). */
const heldKey = (token: Address): string => (isNative(token) ? "native" : token.toLowerCase());

/**
 * What a leg's swap actions take from Settler, stepping through the same holds-ETH state as
 * {@link legSwapActions}: a native-ETH V4 sell and every wrap take all of Settler's ETH ("native"),
 * an unwrap takes all of its WETH, and any other hop sells its input token. A native leg that sells
 * its ETH directly never touches WETH, so it doesn't conflict with a WETH leg through the same pool.
 */
function legSold(token: Address, hops: readonly Pick<QuotedHop, "tokenIn" | "native">[]): Set<string> {
  const sold = new Set<string>();
  let holdsEth = isNative(token);
  for (const h of hops) {
    const sellsEth = h.native === "in";
    if (sellsEth && !holdsEth) sold.add(heldKey(h.tokenIn)); // unwrap
    if (sellsEth || holdsEth) sold.add("native"); // the sell, the wrap after it, or a wrap before a WETH hop
    if (!sellsEth) sold.add(heldKey(h.tokenIn));
    holdsEth = h.native === "out";
  }
  if (holdsEth) sold.add("native"); // the leg-end wrap
  return sold;
}

/**
 * Execution order of an atomic step's legs, as indices into `legs`. Every Settler hop sells its
 * whole balance of the hop's input token, and all transfers land before the first swap. So a leg
 * whose input another leg sells at any hop (an intermediate, the wrapped native a native leg
 * wraps into, or the ETH a native-ETH V4 hop's wraps take) must run first, while Settler's balance
 * of that token is still only its own input.
 * Output-fee legs must also finish before the first USDC fee leg, so their combined
 * fee can be taken before any already-paid output reaches Settler.
 * Independent legs keep their input order. Throws {@link RouteLegConflictError} on a cycle.
 */
export function orderRouteLegs(
  legs: readonly { token: Address; hops: readonly Pick<QuotedHop, "tokenIn" | "native" | "feeBeforeSwap">[] }[],
): number[] {
  const n = legs.length;
  const sold = legs.map(({ token, hops }) => legSold(token, hops));
  const prepaid = legs.map(({ hops }) => paysBeforeSwap(hops));
  // before[j] holds the legs that must run before leg j.
  const before = legs.map((_, j) =>
    legs.flatMap((l, i) => (i !== j && (sold[j].has(heldKey(l.token)) || (prepaid[j] && !prepaid[i])) ? [i] : [])),
  );
  const order: number[] = [];
  const placed = new Set<number>();
  while (order.length < n) {
    const next = legs.findIndex((_, j) => !placed.has(j) && before[j].every((i) => placed.has(i)));
    if (next < 0) break;
    order.push(next);
    placed.add(next);
  }
  if (order.length === n) return order;

  // The legs on a cycle: the unplaced ones that can reach themselves.
  const rest = legs.map((_, i) => i).filter((i) => !placed.has(i));
  const reaches = (from: number, to: number): boolean => {
    const seen = new Set<number>();
    const stack = [...before[from]];
    while (stack.length > 0) {
      const i = stack.pop() as number;
      if (i === to) return true;
      if (seen.has(i) || placed.has(i)) continue;
      seen.add(i);
      stack.push(...before[i]);
    }
    return false;
  };
  const cycle = rest.filter((i) => reaches(i, i));
  throw new RouteLegConflictError((cycle.length > 0 ? cycle : rest).map((i) => legs[i].token));
}

interface PreparedLeg {
  input: TokenAmount;
  /**
   * Planned input, clamped to the sender's live balance. After a claim, the plan's input is what
   * the claim actually delivered (`recalculatePlan`), so a surplus over the original plan is
   * swapped too, while wallet USDC the plan never counted stays put.
   */
  amount: bigint;
  native: boolean;
  hops: QuotedHop[];
  /** Quoted output of the last hop, scaled to `amount`. */
  expectedOut: bigint;
}

async function prepareLeg(chainId: number, leg: RouteStepData["legs"][number], sender: Address): Promise<PreparedLeg> {
  const { input, route } = leg;
  if (route.hops.length === 0) throw new Error("Route has no hops");
  const planned = input.amount;
  const balance = await liveBalance(chainId, input.token, sender);
  // biome-ignore lint/complexity/useMathMinMax: Math.min does not accept bigint
  const amount = planned < balance ? planned : balance;
  if (amount <= 0n) throw new Error(`Insufficient ${input.symbol} balance for the route (planned ${planned})`);
  // A smaller input means proportionally smaller quoted outputs, hence smaller hop minimums.
  const scale = (x: bigint) => (amount === planned ? x : (x * amount) / planned);
  const hops = route.hops.map((h) => ({ ...h, amountIn: scale(h.amountIn), amountOut: scale(h.amountOut) }));
  return { input, amount, native: isNative(input.token), hops, expectedOut: hops[hops.length - 1].amountOut };
}

/** Whether the step pays the user native coin, which Settler can only do by unwrapping. */
const paysNative = (step: TransactionStep, data: RouteStepData): boolean =>
  data.ending.kind === "payout" && (isNative(data.outputToken) || isNative(step.outputToken.token));

/**
 * The token a route actually ends in on chain: the last hop's output. `Route.tokenOut` is the zero
 * address for native output while the hops carry the wrapped token, so it can't be used here.
 */
function routeOnChainOut(route: RouteStepData["legs"][number]["route"]): Address {
  if (route.hops.length === 0) throw new Error("Route has no hops");
  return route.hops[route.hops.length - 1].tokenOut;
}

interface CheckedRouteStep {
  data: RouteStepData;
  /** On-chain output token of every leg (wrapped native for native payouts). */
  routeOut: Address;
  nativeOut: boolean;
}

/** The step's static guards: chain, pinned Settler, leg shape and output token. */
function checkRouteStep(step: TransactionStep): CheckedRouteStep {
  const data = step.route;
  if (!data) throw new Error("Step has no route data");
  const { chainId } = step;
  const { settler, mode } = data;
  if (!SETTLER_ROUTE_CHAINS.includes(chainId)) throw new Error(`Chain ${chainId} is not routed through Settler`);
  if (!PINNED_SETTLER[chainId] || !isAddressEqual(settler, PINNED_SETTLER[chainId])) {
    throw new Error(`Route step Settler ${settler} is not the pinned Settler for chain ${chainId}`);
  }
  if (data.legs.length === 0) throw new Error("Route step has no legs");
  if (mode === "allowance-holder" && data.legs.length !== 1) {
    throw new Error("An allowance-holder route has exactly one leg");
  }

  if (mode === "atomic") {
    const seen = new Set<string>();
    for (const l of data.legs) {
      const key = l.input.token.toLowerCase();
      if (seen.has(key)) throw new Error(`Atomic route legs share the input token ${l.input.token}; merge them first`);
      seen.add(key);
    }
  }

  const routeOut = routeOnChainOut(data.legs[0].route);
  if (data.legs.some((l) => !isAddressEqual(routeOnChainOut(l.route), routeOut))) {
    throw new Error("Every leg of a route step must end in the same token");
  }
  for (const { route } of data.legs) {
    if (route.feeExempt !== data.legs[0].route.feeExempt) throw new Error("Mixed fee status in one Settler batch");
    const marked = route.hops.filter((hop) => hop.feeBeforeSwap);
    if (marked.length === 0) continue;
    if (
      route.feeExempt ||
      marked.length !== 1 ||
      !isAddressEqual(marked[0].tokenIn, USDC[chainId]) ||
      isAddressEqual(routeOut, USDC[chainId])
    ) {
      throw new Error("A route may take its fee before exactly one USDC sell");
    }
  }
  const nativeOut = paysNative(step, data);
  if (nativeOut && !isAddressEqual(routeOut, SWAP_VENUES[chainId].wrappedNative)) {
    throw new Error("A native payout must end in the chain's wrapped native token");
  }
  if (!nativeOut && !isAddressEqual(data.outputToken, routeOut)) {
    throw new Error("Route output token does not match the step's output token");
  }
  return { data, routeOut, nativeOut };
}

/** CCTP contracts and domain for a burn ending; throws when the route can't burn there. */
function burnTarget(chainId: number, destinationChainId: number, routeOut: Address) {
  const usdc = tokenAddresses[chainId];
  const messenger = tokenMessenger[chainId];
  const destinationDomain = chainIdToDomain[destinationChainId];
  if (!usdc || !messenger || destinationDomain === undefined || !isAddressEqual(routeOut, usdc)) {
    throw new Error(`Cannot burn ${routeOut} from chain ${chainId} to chain ${destinationChainId}`);
  }
  return { usdc, messenger, destinationDomain };
}

/**
 * A leg's swaps, with the wraps and unwraps its hops need. Routes hold native value as the wrapped
 * token, except around native-ETH V4 hops: one that sells native is preceded by an unwrap (unless
 * the value is still ETH, as a native input is), and followed by a wrap of whatever a partial fill
 * left, so the sweep can return it; ETH a hop bought is wrapped before the next hop or the leg's
 * end. A native input is wrapped first unless its first hop sells native.
 */
function legSwapActions(settler: Address, leg: PreparedLeg, wrappedNative: Address): Hex[] {
  const actions: Hex[] = [];
  let holdsEth = leg.native;
  for (const h of leg.hops) {
    const sellsEth = h.native === "in";
    if (sellsEth && !holdsEth) actions.push(unwrapAction(wrappedNative));
    if (!sellsEth && holdsEth) actions.push(wrapAction(wrappedNative));
    if (h.feeBeforeSwap) actions.push(feeAction(h.tokenIn));
    actions.push(hopAction(settler, h, withSlippage(h.amountOut)));
    if (sellsEth) actions.push(wrapAction(wrappedNative));
    holdsEth = h.native === "out";
  }
  if (holdsEth) actions.push(wrapAction(wrappedNative));
  return actions;
}

/** Venues that walk ticks and can stop at the price bound with input left unsold. */
const TICK_WALKING: ReadonlySet<QuotedHop["venue"]> = new Set(["uniswap-v3", "pancake-v3", "uniswap-v4"]);

/**
 * Tokens to sweep back to the sender after the swaps: for every leg with a tick-walking hop, the
 * leg's input (wrapped native for a native leg) and each tick-walking hop's input. Deduplicated, in
 * leg order.
 */
function sweptTokens(legs: PreparedLeg[], wrappedNative: Address): Address[] {
  const tokens: Address[] = [];
  const add = (token: Address) => {
    if (!tokens.some((t) => isAddressEqual(t, token))) tokens.push(token);
  };
  for (const l of legs) {
    const walking = l.hops.filter((h) => TICK_WALKING.has(h.venue));
    if (walking.length === 0) continue;
    add(l.native ? wrappedNative : l.input.token);
    for (const h of walking) add(h.tokenIn);
  }
  return tokens;
}

/**
 * Encodes a checked route step's calls, without the AllowanceHolder approval. `burnMaxFee` is the
 * CCTP `maxFee` (already buffered) for burn endings.
 */
function encodeRouteCalls(
  step: TransactionStep,
  { data, routeOut, nativeOut }: CheckedRouteStep,
  legs: PreparedLeg[],
  burnMaxFee: bigint,
  sender: Address,
): { calls: Call[]; minOutput: bigint } {
  const { chainId } = step;
  const { settler, mode, ending } = data;
  const { wrappedNative } = SWAP_VENUES[chainId];
  if (mode === "atomic" && legs.length > 1) {
    // Paths can change between planning and execution, so the order is settled here.
    legs = orderRouteLegs(legs.map((l) => ({ token: l.input.token, hops: l.hops }))).map((i) => legs[i]);
  }

  // Settler charges a percentage of its whole token balance. Take the output
  // fee once, before the USDC-paying legs add their proceeds to that balance.
  const outputFeeLegs = legs.filter((leg) => !paysBeforeSwap(leg.hops));
  const usdcFeeLegs = legs.filter((leg) => paysBeforeSwap(leg.hops));
  const feeExempt = data.legs[0].route.feeExempt;
  const legacy = !step.firstMoveFees;
  const gross = outputFeeLegs.reduce((sum, leg) => sum + leg.expectedOut, 0n);
  const outputNet = feeExempt ? gross : afterFee(gross, !step.firstMoveFees);
  const minOutput = withSlippage(usdcFeeLegs.reduce((sum, leg) => sum + leg.expectedOut, outputNet));
  const swapActions = outputFeeLegs.flatMap((leg) => legSwapActions(settler, leg, wrappedNative));
  if (outputFeeLegs.length && usdcFeeLegs.length)
    swapActions.push(feeAction(routeOut, legacy ? LEGACY_SWAP_FEE_PPM : undefined));
  for (const [i, leg] of usdcFeeLegs.entries()) {
    swapActions.push(...legSwapActions(settler, leg, wrappedNative));
    // Return a partial fill before another USDC sell can charge its remainder again.
    if (i + 1 < usdcFeeLegs.length && leg.hops.some((h) => h.feeBeforeSwap && TICK_WALKING.has(h.venue))) {
      swapActions.push(sweepAction(USDC[chainId], sender));
    }
  }
  // After every leg's swaps, so a sweep never takes a later leg's input.
  const sweepActions = sweptTokens(legs, wrappedNative).map((token) => sweepAction(token, sender));

  const endingActions: Hex[] =
    feeExempt || usdcFeeLegs.length ? [] : [feeAction(routeOut, legacy ? LEGACY_SWAP_FEE_PPM : undefined)];
  let slippage = { recipient: zeroAddress as Address, buyToken: zeroAddress as Address, minAmountOut: 0n };
  if (ending.kind === "payout") {
    if (nativeOut) endingActions.push(unwrapAction(routeOut));
    slippage = {
      recipient: ending.recipient,
      buyToken: nativeOut ? SETTLER_NATIVE : routeOut,
      minAmountOut: minOutput,
    };
  } else {
    const { usdc, messenger, destinationDomain } = burnTarget(chainId, ending.destinationChainId, routeOut);
    endingActions.push(
      burnAction(
        messenger,
        usdc,
        destinationDomain,
        pad(ending.mintRecipient),
        getDestinationCaller(ending.destinationChainId),
        burnMaxFee,
        finalityThresholdFor(BURN_TRANSFER_TYPE),
      ),
    );
    // The burn consumes the output, so Settler has nothing left to check.
  }

  if (mode === "allowance-holder") {
    const [leg] = legs;
    const token = leg.native ? SETTLER_NATIVE : leg.input.token;
    const actions = [
      ...(leg.native ? [] : [transferFromAction(settler, token, leg.amount, pullDeadline())]),
      ...swapActions,
      ...sweepActions,
      ...endingActions,
    ];
    const exec: Call = {
      to: ALLOWANCE_HOLDER,
      data: allowanceHolderExecCalldata(settler, token, leg.amount, executeCalldata(actions, slippage)),
      ...(leg.native ? { value: leg.amount } : {}),
    };
    return { calls: [exec], minOutput };
  }

  // Atomic: the transfers and the execute run in one batch, so nothing rests in Settler.
  const transfers: Call[] = legs
    .filter((l) => !l.native)
    .map((l) => ({
      to: l.input.token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [settler, l.amount] }),
    }));
  const value = legs.filter((l) => l.native).reduce((sum, l) => sum + l.amount, 0n);
  const execute: Call = {
    to: settler,
    data: executeCalldata([...swapActions, ...sweepActions, ...endingActions], slippage),
    ...(value > 0n ? { value } : {}),
  };
  return { calls: [...transfers, execute], minOutput };
}

/**
 * Builds the calls for a Settler route step. Inputs are clamped to the sender's live balance and
 * every hop minimum is recomputed from the quoted outputs at `SLIPPAGE_LIMIT`. `minOutput` is the
 * least the recipient (or the burn) should end up with, net of the Octocash fee.
 */
export async function buildRouteCalls(
  step: TransactionStep,
  sender: Address,
): Promise<{ calls: Call[]; minOutput: bigint }> {
  const checked = checkRouteStep(step);
  const { data, routeOut } = checked;
  const { chainId } = step;
  const legs = await Promise.all(data.legs.map((l) => prepareLeg(chainId, l, sender)));

  let burnMaxFee = 0n;
  if (data.ending.kind === "burn") {
    burnTarget(chainId, data.ending.destinationChainId, routeOut);
    const gross = legs.reduce((sum, l) => sum + l.expectedOut, 0n);
    const expectedNet = data.legs[0].route.feeExempt ? gross : afterFee(gross, !step.firstMoveFees);
    const baseFee = await getBridgeFee(expectedNet, chainId, data.ending.destinationChainId, BURN_TRANSFER_TYPE);
    burnMaxFee = withMaxFeeBuffer(baseFee);
  }

  const { calls, minOutput } = encodeRouteCalls(step, checked, legs, burnMaxFee, sender);
  if (data.mode === "allowance-holder" && !legs[0].native) {
    const [leg] = legs;
    const approvals = await buildERC20ApprovalCalls(
      { ...leg.input, amount: leg.amount, walletAddress: sender },
      ALLOWANCE_HOLDER,
    );
    return { calls: [...approvals, ...calls], minOutput };
  }
  return { calls, minOutput };
}

/**
 * The route step's calls at its planned amounts, for planning-time gas simulation: no balance
 * reads and no fee lookups. An ERC-20 allowance-holder step always gets a plain approval; a burn's
 * `maxFee` comes from the gap between the planned route output and the step's post-fee output.
 */
export function buildPlannedRouteCalls(step: TransactionStep): Call[] {
  const checked = checkRouteStep(step);
  const { data } = checked;
  const legs: PreparedLeg[] = data.legs.map(({ input, route }) => ({
    input,
    amount: input.amount,
    native: isNative(input.token),
    hops: route.hops,
    expectedOut: route.hops[route.hops.length - 1].amountOut,
  }));
  let burnMaxFee = 0n;
  if (data.ending.kind === "burn") {
    const gross = legs.reduce((sum, l) => sum + l.expectedOut, 0n);
    const planned = data.legs[0].route.feeExempt ? gross : afterFee(gross, !step.firstMoveFees);
    const fee = planned > step.outputToken.amount ? planned - step.outputToken.amount : 0n;
    burnMaxFee = withMaxFeeBuffer(fee);
  }
  const { calls } = encodeRouteCalls(step, checked, legs, burnMaxFee, step.inputTokens[0].walletAddress);
  if (data.mode === "allowance-holder" && !legs[0].native) {
    const [leg] = legs;
    const approve: Call = {
      to: leg.input.token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ALLOWANCE_HOLDER, leg.amount] }),
    };
    return [approve, ...calls];
  }
  return calls;
}

const pullDeadline = (): bigint => BigInt(Math.floor(Date.now() / 1000) + PULL_DEADLINE_SECONDS);

/**
 * Pre-flight delivery check for a built route step, with the same policy as
 * {@link simulateSwapDelivery}: a simulated revert or shortfall throws (fail closed); an RPC
 * without `eth_simulateV1` only warns (fail open), since the on-chain minimums still protect funds.
 *
 * Payouts reuse `simulateSwapDelivery`. Burns decode the TokenMessenger's `DepositForBurn` log and
 * require the minimum amount, the step's mint recipient and the destination domain.
 */
export async function simulateRouteDelivery(
  step: TransactionStep,
  sender: Address,
  calls: Call[],
  minOutput: bigint,
): Promise<void> {
  const data = step.route;
  if (!data) throw new Error("Step has no route data");
  const { chainId } = step;
  const { ending } = data;

  if (ending.kind === "payout" && paysNative(step, data)) {
    await simulateNativePayout(chainId, sender, ending.recipient, calls, minOutput);
    return;
  }
  if (ending.kind === "payout") {
    const tokenOut: TokenAmount = {
      ...step.outputToken,
      token: paysNative(step, data) ? zeroAddress : data.outputToken,
      walletAddress: ending.recipient,
    };
    await simulateSwapDelivery(chainId, sender, calls, tokenOut, minOutput);
    return;
  }

  if (calls.length === 0 || minOutput <= 0n) return;
  let sim: { logs: Log[] } | { revertReason: string };
  try {
    sim = await simulateCallLogs(chainId, sender, calls);
  } catch (error) {
    console.warn("[route] Pre-flight simulation unavailable; relying on on-chain minimums.", error);
    return;
  }
  if ("revertReason" in sim) throw new Error(`Route simulation reverted: ${sim.revertReason}`);

  const messenger = tokenMessenger[chainId];
  const burns = parseEventLogs({ abi: depositForBurnEvent, eventName: "DepositForBurn", logs: sim.logs }).filter(
    (l) => messenger !== undefined && isAddressEqual(l.address, messenger),
  );
  if (burns.length !== 1) {
    throw new Error(`Route aborted: simulation emitted ${burns.length} DepositForBurn events, expected exactly 1.`);
  }
  const { amount, mintRecipient, destinationDomain, burnToken, destinationCaller } = burns[0].args;
  if (!isAddressEqual(burnToken, tokenAddresses[chainId])) {
    throw new Error(`Route aborted: simulated burn spends ${burnToken}, not USDC.`);
  }
  if (destinationCaller.toLowerCase() !== getDestinationCaller(ending.destinationChainId).toLowerCase()) {
    throw new Error("Route aborted: simulated burn has an unexpected destinationCaller.");
  }
  if (mintRecipient.toLowerCase() !== pad(ending.mintRecipient).toLowerCase()) {
    throw new Error(`Route aborted: simulated burn mints to ${mintRecipient}, not the step's mintRecipient.`);
  }
  if (destinationDomain !== chainIdToDomain[ending.destinationChainId]) {
    throw new Error(`Route aborted: simulated burn targets CCTP domain ${destinationDomain}, expected another domain.`);
  }
  if (amount < minOutput) {
    throw new Error(`Route aborted: simulated burn of ${amount} is below the quoted minimum of ${minOutput}.`);
  }
}

const multicallAbi = parseAbi(["function getEthBalance(address addr) view returns (uint256)"]);

/**
 * Native payouts emit no Transfer log, so bracket the calls with Multicall3 `getEthBalance(recipient)`
 * reads in one simulation and require the recipient's balance to rise by at least `minOutput`.
 */
async function simulateNativePayout(
  chainId: number,
  sender: Address,
  recipient: Address,
  calls: Call[],
  minOutput: bigint,
): Promise<void> {
  if (calls.length === 0 || minOutput <= 0n) return;
  const multicall = getAddress(slice(getDestinationCaller(chainId), 12));
  const read: Call = {
    to: multicall,
    data: encodeFunctionData({ abi: multicallAbi, functionName: "getEthBalance", args: [recipient] }),
  };
  let before: bigint;
  let after: bigint;
  try {
    const { results } = await getPublicClient(chainId).simulateCalls({
      account: sender,
      calls: [read, ...calls, read],
    });
    const failed = results.find((r) => r.status === "failure");
    if (failed) throw new RouteSimulationRevert(failed.error?.message ?? "execution reverted");
    const decode = (data: Hex | undefined) =>
      decodeFunctionResult({ abi: multicallAbi, functionName: "getEthBalance", data: data ?? "0x" });
    before = decode(results[0].data);
    after = decode(results[results.length - 1].data);
  } catch (error) {
    if (error instanceof RouteSimulationRevert) throw new Error(`Route simulation reverted: ${error.message}`);
    console.warn("[route] Pre-flight simulation unavailable; relying on on-chain minimums.", error);
    return;
  }
  if (after - before < minOutput) {
    throw new Error(
      `Route aborted: simulation shows the recipient would receive ${after - before} wei, below the quoted minimum of ${minOutput}.`,
    );
  }
}

class RouteSimulationRevert extends Error {}
