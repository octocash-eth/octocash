import { type Address, formatUnits, getAddress, isAddressEqual, zeroAddress } from "viem";
import { gnosis, mainnet } from "viem/chains";
import { RAILGUN_SUPPORTED_CHAINS } from "~/data/railgun";
import { SETTLER_ROUTE_CHAINS } from "~/data/settler";
import { chains, transports } from "~/data/supported-chains";
import { USDC as USDC_ADDRESSES } from "~/data/token-contracts";
import {
  type AccountsMap,
  accountFor,
  atomicOn,
  controlledOn,
  deployedOn,
  EIP7702_DELEGATION_PREFIX,
  executorFor,
  isSafeAccount,
  stepGasPayer,
} from "./accounts";
import { deloraPriceKey, fetchDeloraPrices } from "./api/delora";
import { getBridgeFee } from "./cctp";
import { type DeloraSwapLeg, getSwapQuoteWithLegs } from "./delora";
import { getNativeBalance } from "./gas";
import {
  attachGasEstimates,
  buildBridgeSimOps,
  buildGasContext,
  buildOmnibridgeSimOps,
  buildSwapLegSimOps,
  emptyPlanArtifacts,
  estimateChainGasCosts,
  estimateDestinationChainOperations,
  formatGasCostNative,
  type GasContext,
  measureOpsGas,
  type OperationType,
  type PlanArtifacts,
  type RouteDecision,
  type SimOp,
  simulateRouteSteps,
} from "./gas-estimation";
import { flooredDeloraTarget, getGasRefuelQuote } from "./gas-refuel";
import { getOmnibridgeMinPerTx, type OmnibridgeTokenPair, resolveOmnibridgeTokenPair } from "./omnibridge";
import { gatheredAmount, PaymentShortfallError } from "./payment";
import type { OnPlanningProgress } from "./planning-progress";
import { getPublicClient } from "./public-client";
import { decodeRailgunAddress, getShieldedAmountAfterFee, isRailgunAddress } from "./railgun";
import { routeShapeDestinationGas, routeShapeGasBudget } from "./route-shape-gas";
import { getOwnQuote, type OwnQuote } from "./routing";
import { orderRouteLegs, RouteLegConflictError } from "./routing/route-calls";
import { assertOneScope, holdersForScope, type RunScope } from "./run-scope";
import {
  chooseGroupShape,
  decisionFor,
  type GasCostInOut,
  type GroupShape,
  raceTokens,
  stageOneWinner,
  type TokenRace,
} from "./swap-race";
import { groupTokensByChainAndWallet } from "./tokens";
import type { DestinationToken, RouteEnding, RouteStepData, StepResult, TokenAmount, TransactionStep } from "./types";
import { isUnroutableTokenError } from "./unroutable";

const SUPPORTED_CHAINS = Object.keys(chains).map(Number);

/**
 * Per-(chain, wallet) deficit of native gas. Collected during planning instead of
 * throwing, so a `gas-topup` step can be prepended to refuel the wallet from
 * another source (Gas.zip/Delora refuel or same-chain native transfer).
 */
type GasGap = { chainId: number; walletAddress: Address; deficitWei: bigint };
type GasGaps = Map<string, GasGap>;

/**
 * Native balances observed while drafting, keyed by {@link gapKey}. Reused by
 * {@link reconcileGasGaps} so the post-drafting reconciliation doesn't refetch
 * what the capping checks already paid for.
 */
type NativeBalances = Map<string, bigint>;

function gapKey(chainId: number, walletAddress: Address): string {
  return `${chainId}:${getAddress(walletAddress)}`;
}

/** Native coin a wallet already holds for something else, such as a paused payment, which a plan must not touch. */
export type HeldNative = { chainId: number; walletAddress: Address; wei: bigint };

/** The balance cache, with what is held taken off: planning sees only the rest. */
async function balancesWithout(held: readonly HeldNative[] | undefined): Promise<NativeBalances> {
  const balances: NativeBalances = new Map();
  for (const { chainId, walletAddress, wei } of held ?? []) {
    const balance = await getCachedNativeBalance(balances, chainId, walletAddress);
    balances.set(gapKey(chainId, walletAddress), balance > wei ? balance - wei : 0n);
  }
  return balances;
}

/** What a top-up source may not spend: its own needs, plus what it holds for something else. */
function withHeld(firm: Map<string, bigint>, held: readonly HeldNative[] | undefined): Map<string, bigint> {
  if (!held?.length) return firm;
  const merged = new Map(firm);
  for (const { chainId, walletAddress, wei } of held) {
    const key = gapKey(chainId, walletAddress);
    merged.set(key, (merged.get(key) ?? 0n) + wei);
  }
  return merged;
}

/**
 * Records a gas deficit. If the same (chain, wallet) already has a recorded gap,
 * the larger of the two is kept so the eventual top-up covers all paths.
 */
function recordGasGap(gaps: GasGaps, chainId: number, walletAddress: Address, deficitWei: bigint): void {
  if (deficitWei <= 0n) return;
  const key = gapKey(chainId, walletAddress);
  const existing = gaps.get(key);
  const normalized = getAddress(walletAddress) as Address;
  if (existing) {
    if (deficitWei > existing.deficitWei) existing.deficitWei = deficitWei;
    return;
  }
  gaps.set(key, { chainId, walletAddress: normalized, deficitWei });
}

/**
 * Fetches (and caches) a wallet's native balance on a chain.
 */
async function getCachedNativeBalance(balances: NativeBalances, chainId: number, wallet: Address): Promise<bigint> {
  const key = gapKey(chainId, wallet);
  const cached = balances.get(key);
  if (cached !== undefined) return cached;
  const chain = chains[chainId as keyof typeof chains];
  const balance = await getNativeBalance(chain, wallet, transports?.[chainId as keyof typeof transports]);
  balances.set(key, balance);
  return balance;
}

/** Each step's planned output as if it had succeeded, for {@link gatheredAmount} while planning. */
function plannedResults(steps: TransactionStep[]): Record<string, StepResult> {
  return Object.fromEntries(
    steps.map((s) => [s.id, { stepId: s.id, status: "success", chainId: s.chainId, actualOutput: s.outputToken }]),
  );
}

/**
 * Computes the final gas gaps from the drafted plan's *measured* per-step
 * estimates, superseding the budget-based deficits sketched while drafting.
 *
 * For each (chain, executing wallet): required = Σ `estimatedGas.gasCostWei`
 * over the wallet's steps + the native it spends from its pre-existing balance
 * (native inputs without provenance — provenance-tagged native arrived from an
 * earlier in-plan step and doesn't draw the balance down). A wallet whose
 * balance covers that is not a gap, even if the budget math said otherwise;
 * a wallet whose measured cost exceeds the budget gets the bigger top-up it
 * actually needs. Must run after {@link attachGasEstimates} and before
 * {@link createGasTopUpSteps}.
 */
async function reconcileGasGaps(
  steps: TransactionStep[],
  balances: NativeBalances,
  log: (...args: unknown[]) => void,
  accounts?: AccountsMap,
): Promise<{ gaps: GasGaps; requirements: Map<string, bigint>; gasOnly: Map<string, bigint> }> {
  const gaps: GasGaps = new Map();
  // Gas is charged to whoever SIGNS the step: the wallet itself for EOAs, the
  // owner EOA for Safe steps (execTransaction's msg.sender pays). Native
  // *value* always comes from the step wallet's own balance, so for Safe
  // steps the two are tracked under different keys.
  const groups = new Map<string, { chainId: number; wallet: Address; gasWei: bigint; nativeSpendWei: bigint }>();

  const groupFor = (chainId: number, wallet: Address) => {
    const key = gapKey(chainId, wallet);
    let group = groups.get(key);
    if (!group) {
      group = { chainId, wallet: getAddress(wallet) as Address, gasWei: 0n, nativeSpendWei: 0n };
      groups.set(key, group);
    }
    return group;
  };

  for (const step of steps) {
    if (
      step.type === "attestation" ||
      step.type === "gas-topup" ||
      step.type === "gas-topup-wait" ||
      step.type === "gnosis-wait"
    )
      continue;
    const wallet = step.inputTokens[0]?.walletAddress;
    if (!wallet) continue;
    const gasPayer = stepGasPayer(step, accounts);
    groupFor(step.chainId, gasPayer).gasWei += step.estimatedGas?.gasCostWei ?? 0n;
    if (step.exactAmount !== undefined) {
      // A payment spends its exact amount, not its inputs: what arrives in the plan pays first, the wallet's own
      // balance only the rest.
      if (isAddressEqual(step.outputToken.token, zeroAddress)) {
        const inPlace = step.inputTokens.reduce((sum, t) => (t.provenance === undefined ? sum + t.amount : sum), 0n);
        const arriving = gatheredAmount(step, plannedResults(steps), steps) - inPlace;
        if (step.exactAmount > arriving) groupFor(step.chainId, wallet).nativeSpendWei += step.exactAmount - arriving;
      }
      continue;
    }
    for (const input of step.inputTokens) {
      if (
        isAddressEqual(input.token, zeroAddress) &&
        input.provenance === undefined &&
        isAddressEqual(input.walletAddress, wallet)
      ) {
        groupFor(step.chainId, wallet).nativeSpendWei += input.amount;
      }
    }
  }

  for (const group of groups.values()) {
    const balance = await getCachedNativeBalance(balances, group.chainId, group.wallet);
    const required = group.gasWei + group.nativeSpendWei;
    if (balance >= required) continue;

    if (isSafeAccount(accounts, group.wallet)) {
      // A Safe's shortfall can only be native VALUE (its gas is charged to
      // the owner EOA above), and Safes aren't refuelable by gas-topup steps
      // (their native can't be sent with a quick EOA transfer) — hard error.
      const chainName = chains[group.chainId as keyof typeof chains]?.name ?? `chain ${group.chainId}`;
      throw new Error(
        `PlanningError: Safe ${group.wallet} holds ${formatGasCostNative(balance)} native on ${chainName} but the ` +
          `plan spends ${formatGasCostNative(group.nativeSpendWei)}. Reduce the selected native amount.`,
      );
    }

    recordGasGap(gaps, group.chainId, group.wallet, required - balance);
    log(
      `🔍 [DEBUG] Reconciled gas gap on chain ${group.chainId} for ${group.wallet}: balance=${balance.toString()}, gas=${group.gasWei.toString()}, nativeSpend=${group.nativeSpendWei.toString()}, deficit=${(required - balance).toString()}`,
    );
  }

  // `requirements`: everything a wallet needs on a chain. `gasOnly`: its gas alone; in a consolidation the native it
  // moves can still fund top-ups, because the executor shrinks that at run time.
  const requirements = new Map<string, bigint>();
  const gasOnly = new Map<string, bigint>();
  for (const [key, group] of groups) {
    requirements.set(key, group.gasWei + group.nativeSpendWei);
    gasOnly.set(key, group.gasWei);
  }
  return { gaps, requirements, gasOnly };
}

/**
 * Prefers a separate executor over a refuel: when a Safe's gas payer can't
 * cover the execTransaction gas on a chain, re-stamps those steps'
 * `executorAddress` onto another connected plain EOA whose balance covers
 * them ON TOP of its own obligations, so re-reconciliation shrinks or erases
 * the gap without bridging a top-up. execTransaction is permissionless once
 * signatures meet the threshold, so the executor needs no Safe ownership.
 * All-or-nothing per gap: partial reassignment (per batch group) is a
 * possible future refinement. Returns whether anything was stamped — the
 * caller then re-runs {@link reconcileGasGaps} under the new payers, and any
 * residual gap falls back to the gas-topup path.
 */
async function assignSafeExecutors(
  steps: TransactionStep[],
  gaps: GasGaps,
  requirements: Map<string, bigint>,
  connectedWallets: readonly Address[],
  accounts: AccountsMap | undefined,
  balances: NativeBalances,
  log: (...args: unknown[]) => void,
): Promise<boolean> {
  let stamped = false;
  for (const gap of gaps.values()) {
    const safeSteps = steps.filter(
      (step) =>
        step.chainId === gap.chainId &&
        step.execution?.via === "safe" &&
        isAddressEqual(step.execution.executorAddress ?? step.execution.ownerAddress, gap.walletAddress),
    );
    if (safeSteps.length === 0) continue; // pure EOA gap — refuel handles it
    const safeGasWei = safeSteps.reduce((sum, step) => sum + (step.estimatedGas?.gasCostWei ?? 0n), 0n);
    if (safeGasWei === 0n) continue;

    let chosen: { wallet: Address; balance: bigint } | null = null;
    for (const wallet of connectedWallets) {
      // Plain EOAs only: they keep the eoaSend submission semantics (Safes
      // can't submit for other Safes; smart wallets route via EIP-5792).
      if (accountFor(accounts, wallet).kind !== "eoa") continue;
      if (isAddressEqual(wallet, gap.walletAddress)) continue;
      // The candidate must cover the Safe gas ON TOP of its own gas and
      // native-value obligations on this chain — never create a new gap.
      const needed = safeGasWei + (requirements.get(gapKey(gap.chainId, wallet)) ?? 0n);
      const balance = await getCachedNativeBalance(balances, gap.chainId, wallet);
      if (balance < needed) continue;
      // Richest sufficient candidate: deterministic, max headroom for fee drift.
      if (!chosen || balance > chosen.balance) chosen = { wallet: getAddress(wallet) as Address, balance };
    }
    if (!chosen) continue; // no funded candidate — refuel fallback

    for (const step of safeSteps) {
      if (step.execution?.via === "safe") step.execution.executorAddress = chosen.wallet;
    }
    const key = gapKey(gap.chainId, chosen.wallet);
    requirements.set(key, (requirements.get(key) ?? 0n) + safeGasWei);
    stamped = true;
    log(
      `🔍 [DEBUG] Safe executor reassigned on chain ${gap.chainId}: ${gap.walletAddress} lacks gas, ` +
        `${chosen.wallet} submits execTransaction for ${safeSteps.length} step(s) (${safeGasWei.toString()} wei)`,
    );
  }
  return stamped;
}

/**
 * Assumed worst-case cross-chain top-up overhead (refuel fee + relayer +
 * slippage), as a fraction of the delivered amount, in basis points. Native
 * bridges (Across-style) typically run ~0.1–1%; 1.5% is a conservative
 * catch-all. Used ONLY to gate dust top-ups — not to size the recorded deficit
 * — so we don't request a cross-chain refuel to move an amount the fees would
 * eat. Same-chain refuels have ~no overhead, so this slightly over-rejects gaps
 * that end up funded same-chain, an acceptable bias for a dust guard.
 */
const ASSUMED_TOPUP_OVERHEAD_BPS = 150n;

/**
 * Minimum native amount worth topping up for: the operation gas plus the assumed
 * refuel overhead on the whole deficit it would take to deliver it. At or below
 * this, a cross-chain top-up costs more than the amount it would rescue, so the
 * caller refuses (sole dust) or drops the dust native (other value present).
 */
function dustTopUpThreshold(amount: bigint, gasCost: bigint, balance: bigint): bigint {
  const deficit = amount + gasCost - balance;
  const assumedOverhead = deficit > 0n ? (deficit * ASSUMED_TOPUP_OVERHEAD_BPS) / 10_000n : 0n;
  return gasCost + assumedOverhead;
}

/**
 * Refuses to plan when the user selected a native amount on a wallet that can't
 * cover its own gas AND that amount is no larger than the gas needed to move it.
 *
 * Recording a gas gap here would prepend a `gas-topup` step that bridges native
 * in from another wallet — costing extra gas plus a refuel fee — just to
 * consolidate an amount worth less than those fees. That's a guaranteed net
 * loss, so we surface an actionable error instead (mirrors the pre-top-up
 * behavior the user already knew). Only used when the dust native is the sole
 * asset on that wallet; if other value is present the caller drops the dust
 * native and tops up for the rest.
 */
function throwNativeAmountTooSmall(chainId: number, walletAddress: Address, amount: bigint, gasCost: bigint): never {
  const chain = chains[chainId as keyof typeof chains];
  const chainName = chain?.name ?? `chain ${chainId}`;
  const symbol = chain?.nativeCurrency?.symbol ?? "ETH";
  throw new Error(
    `The ${symbol} amount selected on ${chainName} from ${walletAddress} ` +
      `(~${formatGasCostNative(amount)} ${symbol}) is smaller than the gas needed to move it ` +
      `(~${formatGasCostNative(gasCost)} ${symbol}). Topping up gas to consolidate it would cost ` +
      `more than it's worth. Deselect ${symbol}, increase its amount, or add more ${symbol} to the wallet.`,
  );
}

/** Absolute floor for value routed through the Gnosis<->mainnet hop: $10. */
export const GNOSIS_ROUTE_MIN_USD = 10;

/**
 * The mainnet hop's gas must not exceed 1/N of the routed value (N = 5 ⇒ 20%).
 * Together with the absolute floor this keeps Gnosis routes from spending more
 * on Ethereum gas than the dust they rescue is worth.
 */
const GNOSIS_HOP_MAX_GAS_SHARE = 5;

/** One bridged flavor of a Gnosis route, for the value-floor check. */
type RoutedValue = { token: Address; chainId: number; decimals: number; amount: bigint };

/** Figures explaining why a Gnosis route falls below the value floor. */
type GnosisFloorShortfall = { totalUsd: number; minUsd: number; hopGasUsd: number };

/**
 * Evaluates whether a Gnosis route's mainnet hop (Omnibridge claim and/or
 * CCTP leg) would eat too much of the routed value. Returns the shortfall
 * figures when the route isn't worth it, or `null` when it is — or when it
 * can't be judged (a transient price outage must not fail an otherwise valid
 * plan).
 *
 * `routed` lists each bridged flavor: USDC on the fallback route, the
 * destination token's bridge twin on the direct route, or both in a mixed
 * ingress. USDC counts $1 per unit outright; other tokens use the Delora
 * spot price. When only the ETH price is unavailable the absolute $10 floor
 * still applies.
 */
async function gnosisRouteShortfall(
  routed: RoutedValue[],
  hopOps: OperationType[],
  gasCtx: GasContext,
  log: (...args: unknown[]) => void,
): Promise<GnosisFloorShortfall | null> {
  const isUsdc = (entry: RoutedValue) =>
    isAddressEqual(
      entry.token,
      (USDC_ADDRESSES[entry.chainId as keyof typeof USDC_ADDRESSES] as Address | undefined) ?? zeroAddress,
    );
  const needsPrice = routed.filter((entry) => !isUsdc(entry));
  let totalUsd: number | null = null;

  let minUsd = GNOSIS_ROUTE_MIN_USD;
  let hopGasUsd = 0;
  try {
    const pricePairs: { chainId: number; token: Address }[] = [
      { chainId: mainnet.id, token: zeroAddress },
      ...needsPrice.map((entry) => ({ chainId: entry.chainId, token: entry.token })),
    ];
    const priceMap = await fetchDeloraPrices(pricePairs);

    totalUsd = 0;
    for (const entry of routed) {
      const price = isUsdc(entry) ? 1 : priceMap.get(deloraPriceKey(entry.chainId, entry.token));
      if (price === undefined) {
        log(`⚠️ [DEBUG] No price for routed token ${entry.token}; skipping the Gnosis route value floor`);
        totalUsd = null;
        break;
      }
      totalUsd += price * Number(formatUnits(entry.amount, entry.decimals));
    }

    const hopGas = await estimateChainGasCosts(mainnet.id, hopOps, gasCtx.maxFeePerGas[mainnet.id]);
    const ethUsd = priceMap.get(deloraPriceKey(mainnet.id, zeroAddress)) ?? 0;
    hopGasUsd = ethUsd * Number(formatUnits(hopGas.totalGasCost, 18));
    const gasFloorUsd = hopGasUsd * GNOSIS_HOP_MAX_GAS_SHARE;
    if (gasFloorUsd > minUsd) minUsd = gasFloorUsd;
  } catch (error) {
    log(`⚠️ [DEBUG] Gnosis route pricing/gas floor unavailable, using what's known: ${String(error)}`);
    if (totalUsd === null) {
      // The price fetch itself failed. All-USDC routes are $1/unit without a
      // price, so the absolute floor still applies; otherwise skip the check.
      if (needsPrice.length > 0) return null;
      totalUsd = routed.reduce((sum, entry) => sum + Number(formatUnits(entry.amount, entry.decimals)), 0);
    }
  }

  if (totalUsd === null) return null;
  if (totalUsd < minUsd) return { totalUsd, minUsd, hopGasUsd };
  return null;
}

/** Human sentence explaining a {@link GnosisFloorShortfall}, shared by the
 * hard reject (ingress / all-Gnosis egress) and the drop-with-warning path. */
function gnosisFloorMessage({ totalUsd, minUsd, hopGasUsd }: GnosisFloorShortfall, direction: "from" | "to"): string {
  const gasNote = hopGasUsd > 0 ? ` costing ~$${hopGasUsd.toFixed(2)} in gas` : "";
  return (
    `Consolidating $${totalUsd.toFixed(2)} ${direction === "from" ? "from" : "to"} Gnosis requires an ` +
    `Ethereum mainnet hop${gasNote}, which isn't worth it below ~$${minUsd.toFixed(2)}.`
  );
}

/**
 * Hard-reject flavor of {@link gnosisRouteShortfall}: used on ingress (the
 * hop IS the route to the destination, nothing can be left out) — egress
 * instead drops the Gnosis tokens with a warning in `planConsolidation`.
 */
async function assertGnosisRouteWorthIt(
  routed: RoutedValue[],
  hopOps: OperationType[],
  gasCtx: GasContext,
  direction: "from" | "to",
  log: (...args: unknown[]) => void,
): Promise<void> {
  const shortfall = await gnosisRouteShortfall(routed, hopOps, gasCtx, log);
  if (!shortfall) return;
  throw new Error(
    `PlanningError: ${gnosisFloorMessage(shortfall, direction)} ` +
      `Add more value or ${direction === "from" ? "deselect the Gnosis tokens" : "choose a different destination chain"}.`,
  );
}

/**
 * A resolved direct token<->token Omnibridge route: the destination token is
 * itself registered on the bridge, so the sending side swaps everything into
 * its twin and bridges it 1:1 instead of routing value through USDC (e.g.
 * DAI + USDC + GNO -swap-> GNO -bridge-> GNO). Omnibridge twins share
 * decimals (the bridged deployment copies the native token's), so one
 * symbol/decimals pair describes both sides.
 */
type GnosisDirectRoute = {
  pair: OmnibridgeTokenPair;
  symbol: string;
  decimals: number;
};

/**
 * Enforces the sending mediator's per-transaction minimum on every wallet's
 * bridged amount for a direct route — `relayTokens` reverts below it. The
 * fallback USDC route keeps its historical behavior (the legacy USDC minimum
 * is far under the $10 route floor).
 */
async function assertOmnibridgeMinPerTx(
  direction: "egress" | "ingress",
  token: Address,
  route: GnosisDirectRoute,
  walletAmounts: { walletAddress: Address; amount: bigint }[],
): Promise<void> {
  const min = await getOmnibridgeMinPerTx(direction, token);
  const below = walletAmounts.find((w) => w.amount < min);
  if (below) {
    throw new Error(
      `PlanningError: The ${route.symbol} amount from ${below.walletAddress} ` +
        `(${formatUnits(below.amount, route.decimals)} ${route.symbol}) is below the Omnibridge minimum of ` +
        `${formatUnits(min, route.decimals)} ${route.symbol} per transaction. Add more value from that wallet.`,
    );
  }
}

/**
 * Wallets sign on their source chain and (since the same address is the
 * default CCTP mintRecipient and the intermediate-wallet candidate pool) need
 * to be reachable everywhere they're used. EOAs are the same address on every
 * chain; a registered Safe is usable only on chains where discovery verified a
 * deployment controlled by the connected owner; a registered smart account
 * (ERC-4337 wallet connected as itself) only where its contract code was
 * verified. Unregistered contract addresses are rejected — bridging to them
 * risks stranded funds. The destination wallet only needs this check when
 * it's itself a connected wallet (intermediate-wallet candidate) or a Safe of
 * the person's, also as the `recipient` of a payment; an arbitrary address can
 * be a contract and just receive ERC20.
 *
 * EIP-7702-delegated EOAs report non-empty bytecode but are still EOAs (same
 * address on every chain, signable by the original key), so we recognize the
 * `0xef0100` designation prefix and let them through.
 */
async function assertAccountsUsable(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  connectedWallets: readonly Address[],
  accounts: AccountsMap | undefined,
  recipient?: Address,
): Promise<void> {
  const pairs = new Map<string, { address: Address; chainId: number }>();
  for (const t of sourceTokens) {
    pairs.set(`${t.chainId}:${t.walletAddress.toLowerCase()}`, { address: t.walletAddress, chainId: t.chainId });
  }
  const { chainId: destChainId, walletAddress: destination } = destinationToken;
  const receivers = [destination, ...(recipient ? [recipient] : [])].filter(
    (address) =>
      isSafeAccount(accounts, address) ||
      (address === destination && connectedWallets.some((w) => isAddressEqual(w, address))),
  );
  for (const address of receivers) {
    pairs.set(`${destChainId}:${address.toLowerCase()}`, { address, chainId: destChainId });
  }

  await Promise.all(
    Array.from(pairs.values()).map(({ address, chainId }) => assertAccountUsableOnChain(address, chainId, accounts)),
  );
}

/**
 * Throws when `address` is not usable on `chainId`: an unregistered
 * (non-EIP-7702) contract, or a registered Safe without a controlled, verified
 * deployment there. Registered Safes additionally get a `getCode` freshness
 * check — a stale discovery snapshot must never route funds to an address
 * with no contract behind it. Also used standalone for the intermediate
 * wallet on mainnet when a plan routes through the Gnosis<->mainnet
 * Omnibridge hop — the hop's claim/burn steps execute on mainnet, a chain the
 * source/destination sweep may not otherwise cover.
 */
async function assertAccountUsableOnChain(
  address: Address,
  chainId: number,
  accounts: AccountsMap | undefined,
): Promise<void> {
  const chainName = chains[chainId as keyof typeof chains]?.name ?? `chain ${chainId}`;
  const account = accountFor(accounts, address);

  if (account.kind === "safe") {
    if (!controlledOn(account, chainId)) {
      throw new Error(
        `SafeNotDeployedError: Safe ${address} has no deployment controlled by your connected owner on ${chainName}.`,
      );
    }
    const code = await getPublicClient(chainId).getCode({ address });
    if (code === undefined || code === "0x") {
      throw new Error(
        `SafeNotDeployedError: Safe ${address} has no contract code on ${chainName} — refusing to route funds there.`,
      );
    }
    return;
  }

  if (account.kind === "smart") {
    if (!deployedOn(account, chainId)) {
      throw new Error(
        `SmartAccountNotDeployedError: Smart wallet ${address} has no verified contract code on ${chainName} — ` +
          `it can only send and receive on chains where it is deployed.`,
      );
    }
    // Freshness re-check, same doctrine as Safe: a stale detection snapshot
    // must never route funds to an address with no contract behind it.
    const code = await getPublicClient(chainId).getCode({ address });
    if (code === undefined || code === "0x") {
      throw new Error(
        `SmartAccountNotDeployedError: Smart wallet ${address} has no contract code on ${chainName} — refusing to route funds there.`,
      );
    }
    return;
  }

  const code = await getPublicClient(chainId).getCode({ address });
  const hasCode = code !== undefined && code !== "0x";
  const is7702 = hasCode && code.toLowerCase().startsWith(EIP7702_DELEGATION_PREFIX);
  if (hasCode && !is7702) {
    throw new Error(
      `PlanningError: Smart-account wallets must be detected before use. ${address} is a contract on ${chainName}. ` +
        `If this is a Gnosis Safe, connect one of its owners and enable it from the Safe accounts panel; ` +
        `if it's a smart wallet, reconnect it so it can be detected.`,
    );
  }
}

/** Max source tokens accepted by a single consolidation plan. */
export const MAX_SOURCE_TOKENS = 50;

/**
 * Finds a suitable intermediate wallet in case the destination wallet is not connected
 * It ensures the wallet has sufficient gas to execute the claim and transfer steps
 *
 * @param sourceTokens - Array of source tokens
 * @param destinationToken - Destination token
 * @param connectedWallets - Array of connected wallets
 * @returns The intermediate wallet address
 */
/**
 * Predicts the destination-chain ops a specific candidate intermediate wallet
 * would execute. The shape depends on whether the candidate is the destination
 * wallet (no final transfer) and on which source tokens it holds on the dest
 * chain (those participate in the same final swap as bridged USDC).
 */
function predictIntermediateDestinationOps(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  candidate: Address,
  isCandidateDestination: boolean,
  isRailgun = false,
): OperationType[] {
  const destChainId = destinationToken.chainId;
  const destChainUsdc = USDC_ADDRESSES[destChainId as keyof typeof USDC_ADDRESSES] as Address | undefined;
  const destIsNative = isAddressEqual(destinationToken.token, zeroAddress);
  // When the destination is Gnosis the CCTP claim runs on the mainnet hub, not
  // on the destination chain, so it doesn't count toward dest-chain ops.
  const hasBridges = destChainId !== gnosis.id && sourceTokens.some((t) => t.chainId !== destChainId);

  const candidateDestSources = sourceTokens.filter(
    (t) => t.chainId === destChainId && isAddressEqual(t.walletAddress, candidate),
  );
  const candidateNonMatching = candidateDestSources.filter((t) => !isAddressEqual(t.token, destinationToken.token));

  const bridgedUsdcNeedsSwap = hasBridges && !!destChainUsdc && !isAddressEqual(destinationToken.token, destChainUsdc);
  const nonNativeFromSources = candidateNonMatching.filter((t) => !isAddressEqual(t.token, zeroAddress)).length;
  const nonNativeSwapTokenCount = nonNativeFromSources + (bridgedUsdcNeedsSwap ? 1 : 0);
  const hasNativeInFinalSwap = candidateNonMatching.some((t) => isAddressEqual(t.token, zeroAddress));

  return estimateDestinationChainOperations(
    hasBridges,
    nonNativeSwapTokenCount,
    hasNativeInFinalSwap,
    // Railgun destinations never end with a public transfer — the candidate
    // itself performs the final shield (approve + shield ops below).
    !isCandidateDestination && !isRailgun,
    destIsNative,
    isRailgun,
  );
}

async function resolveIntermediateWallet(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  connectedWallets: readonly Address[],
  gasCtx: GasContext,
  balances: NativeBalances,
  isRailgun = false,
  accounts: AccountsMap | undefined,
  scope: RunScope,
  needsMainnetHub = false,
): Promise<Address> {
  const destinationWallet = destinationToken.walletAddress;
  const destChainId = destinationToken.chainId;
  const chain = chains[destChainId as keyof typeof chains];
  const chainName = chain?.name ?? `chain ${destChainId}`;

  // A run from a Safe: its funds must never be custodied by another wallet,
  // not even transiently — the intermediate can ONLY be that Safe. The owner
  // EOA still signs and submits (execTransaction, permissionless claims), but
  // mint recipients, hub balances, and final swaps all live on the Safe. The
  // receiver, another Safe included, only gets the final swap or transfer.
  if (scope.kind === "safe") {
    if (!controlledOn(accountFor(accounts, scope.safe), destChainId)) {
      throw new Error(
        `PlanningError: Safe ${scope.safe} isn't on ${chainName}, or you can't sign for it there. ` +
          `Its money never goes through another wallet, so choose a network where you can use this Safe.`,
      );
    }
    await assertAccountUsableOnChain(scope.safe, destChainId, accounts);
    await getCachedNativeBalance(balances, destChainId, scope.safe);
    // Written as in its tokens (all of them are in this Safe), because grouping compares it as written.
    return sourceTokens[0].walletAddress;
  }

  // Source wallets first, then the other connected ones. Never a Safe, also
  // when it is the destination: it would have to sign. Then an account gathers
  // and the Safe receives one final transfer.
  const holders = holdersForScope(
    [...new Set([...sourceTokens.map((token) => token.walletAddress), ...connectedWallets])],
    accounts,
    scope,
  );

  // A Railgun destination has no public destination wallet (the UI passes a
  // zero-address placeholder), so a connected wallet is always chosen below.
  const isDestinationConnected = !isRailgun && holders.some((wallet) => isAddressEqual(wallet, destinationWallet));

  if (isDestinationConnected) {
    // Even if the destination wallet can't cover its own dest-chain gas it is
    // still the intermediate; `reconcileGasGaps` sizes the top-up afterwards
    // from the drafted steps' measured estimates.
    await getCachedNativeBalance(balances, destChainId, destinationWallet);
    return destinationWallet;
  }

  // ERC-4337 smart wallets ARE candidates (they sign synchronously and are
  // often the user's only wallet — including for Railgun shields, which use
  // a random ephemeral note key), but only where their code is verified —
  // on the destination chain, and on mainnet when the plan routes through
  // the Gnosis hub (the hop's claim/deposit steps execute there).
  const searchOrder = holders.filter((wallet) => {
    const account = accountFor(accounts, wallet);
    return deployedOn(account, destChainId) && (!needsMainnetHub || deployedOn(account, mainnet.id));
  });

  // Find first wallet whose destination-chain balance covers its predicted ops
  // (each candidate may need a different op shape — e.g. one holds extra
  // dest-chain source tokens that increase the final-swap batch). The shape
  // check runs on conservative budgets — the steps don't exist yet — so it
  // biases toward candidates that need no top-up at all.
  for (const wallet of searchOrder) {
    const destOps = predictIntermediateDestinationOps(sourceTokens, destinationToken, wallet, false, isRailgun);
    const destGas = await estimateChainGasCosts(destChainId, destOps, gasCtx.maxFeePerGas[destChainId]);
    const balance = await getCachedNativeBalance(balances, destChainId, wallet);
    if (balance >= destGas.totalGasCost) {
      return wallet;
    }
  }

  // No connected wallet has enough — pick the first one; reconcileGasGaps
  // records its measured deficit once the plan is drafted.
  if (searchOrder.length > 0) {
    return searchOrder[0];
  }

  throw new Error(
    `PlanningError: Destination wallet ${destinationWallet} is not connected and no connected wallet found for ${chainName}`,
  );
}

/**
 * Validates that all input parameters meet the requirements for planning
 *
 * Checks include:
 * - Source tokens array is not empty and contains no more than 50 tokens
 * - All token amounts are greater than 0
 * - All chains (source and destination) are supported
 *
 * @param sourceTokens - Array of tokens to consolidate
 * @param destinationToken - Target token and chain for consolidation
 * @param log - Logging function for debug output
 *
 * @throws {Error} PlanningError if validation fails
 * @throws {Error} UnsupportedRouteError if chain is not supported
 */
function validateInputs(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  connectedWallets: readonly Address[],
  log: (...args: unknown[]) => void,
): void {
  log("🔍 [DEBUG] planConsolidation called with:", {
    sourceTokensCount: sourceTokens.length,
    sourceTokens: sourceTokens.map((t) => ({
      chainId: t.chainId,
      token: t.token,
      symbol: t.symbol,
      amount: t.amount.toString(),
      walletAddress: t.walletAddress,
    })),
    destinationToken: {
      chainId: destinationToken.chainId,
      token: destinationToken.token,
      symbol: destinationToken.symbol,
      walletAddress: destinationToken.walletAddress,
    },
  });

  if (!sourceTokens || sourceTokens.length === 0) {
    throw new Error("PlanningError: Source tokens cannot be empty");
  }

  if (sourceTokens.length > MAX_SOURCE_TOKENS) {
    throw new Error(`PlanningError: Too many source tokens (max ${MAX_SOURCE_TOKENS})`);
  }

  for (const token of sourceTokens) {
    if (token.amount <= 0n) {
      throw new Error(`PlanningError: Token amount must be greater than 0`);
    }
    if (!SUPPORTED_CHAINS.includes(token.chainId)) {
      throw new Error(`UnsupportedRouteError: Chain ${token.chainId} is not supported`);
    }
  }

  if (!SUPPORTED_CHAINS.includes(destinationToken.chainId)) {
    throw new Error(`UnsupportedRouteError: Destination chain ${destinationToken.chainId} is not supported`);
  }

  if (destinationToken.railgunAddress !== undefined) {
    if (!isRailgunAddress(destinationToken.railgunAddress)) {
      throw new Error("PlanningError: Invalid Railgun (0zk) destination address");
    }
    if (!RAILGUN_SUPPORTED_CHAINS.includes(destinationToken.chainId)) {
      throw new Error(
        `UnsupportedRouteError: Railgun is not deployed on chain ${destinationToken.chainId}. Supported chains: Ethereum, Polygon, Arbitrum.`,
      );
    }
    if (isAddressEqual(destinationToken.token, zeroAddress)) {
      throw new Error(
        "PlanningError: Native coins cannot be shielded into Railgun. Choose an ERC20 destination token (e.g. WETH).",
      );
    }
    const decoded = decodeRailgunAddress(destinationToken.railgunAddress);
    if (decoded.chainId !== undefined && decoded.chainId !== destinationToken.chainId) {
      throw new Error(
        `PlanningError: The Railgun address is bound to chain ${decoded.chainId} but the destination chain is ${destinationToken.chainId}`,
      );
    }
  }

  const missingSourceWallet = sourceTokens.find(
    (token) => !connectedWallets.some((wallet) => isAddressEqual(wallet, token.walletAddress)),
  );

  if (missingSourceWallet) {
    throw new Error(
      `PlanningError: Source wallet ${missingSourceWallet.walletAddress} is not among the connected wallets`,
    );
  }
}

/**
 * One quoted same-address swap group awaiting step creation: the inputs it
 * consumes, the summed output of the provider that won it (no provenance
 * yet), and that provider's quote — Delora legs for gas simulation, or our
 * own Settler route.
 */
interface QuotedSwapGroup {
  group: TokenAmount[];
  output: TokenAmount;
  /** Delora legs; empty when `provider` is "own". */
  legs: DeloraSwapLeg[];
  provider: "own" | "delora";
  /** Present when `provider` is "own". */
  own?: OwnQuote;
}

/** How a (chain, wallet) group's swaps race and which onward bridge they feed. */
interface RaceOptions {
  maxFeePerGas: bigint;
  /** The destination chain's gas price, for the extra CCTP mints a per-token-burn group pays there. */
  destinationMaxFeePerGas: bigint;
  account: "eoa" | "safe" | "smart-atomic" | "smart-nonatomic";
  /** Where the group's value goes next (the CCTP destination, or this chain). */
  destinationChainId: number;
  bridge: "cctp" | "none";
}

/** Whether the account kind can run route legs as one atomic batch. */
const isAtomicAccount = (kind: RaceOptions["account"]): boolean => kind === "safe" || kind === "smart-atomic";

/** Account kind for shape selection: only Safes and atomic smart wallets batch atomically. */
function routeAccountKind(accounts: AccountsMap | undefined, wallet: Address, chainId: number): RaceOptions["account"] {
  const account = accountFor(accounts, wallet);
  if (account.kind === "safe") return "safe";
  if (account.kind === "smart") return atomicOn(account, chainId) ? "smart-atomic" : "smart-nonatomic";
  return "eoa";
}

/**
 * Values gas spent on `gasChainId` in the output token: units × maxFeePerGas,
 * converted through Delora's USD prices for that chain's native coin and the
 * output token (on its own chain). Without either price it returns 0, so the
 * race scores on outputs alone.
 */
async function gasCostInOutFor(
  gasChainId: number,
  target: Omit<TokenAmount, "amount">,
  maxFeePerGas: bigint,
): Promise<GasCostInOut> {
  const zero: GasCostInOut = () => 0n;
  if (!maxFeePerGas) return zero;
  const prices = await fetchDeloraPrices([
    { chainId: gasChainId, token: zeroAddress },
    { chainId: target.chainId, token: target.token },
  ]).catch(() => new Map<string, number>());
  const nativeUsd = prices.get(deloraPriceKey(gasChainId, zeroAddress));
  const outUsd = prices.get(deloraPriceKey(target.chainId, target.token));
  if (!nativeUsd || !outUsd) return zero;
  const nativeDecimals = chains[gasChainId as keyof typeof chains]?.nativeCurrency.decimals ?? 18;
  const RATIO_SCALE = 10n ** 18n;
  const ratio = BigInt(Math.round((nativeUsd / outUsd) * 1e18));
  return (gasUnits) =>
    (gasUnits * maxFeePerGas * ratio * 10n ** BigInt(target.decimals)) / (10n ** BigInt(nativeDecimals) * RATIO_SCALE);
}

/** The quote a race's chosen provider gives, as a step-ready group. */
function quotedFromRace(
  race: TokenRace,
  provider: "own" | "delora",
  target: Omit<TokenAmount, "amount">,
): QuotedSwapGroup {
  if (provider === "own" && race.own) {
    // Our route pays out to the target wallet (or burns toward it), like Delora's quote does.
    return {
      group: race.group,
      output: { ...race.own.output, walletAddress: target.walletAddress },
      legs: [],
      provider: "own",
      own: race.own,
    };
  }
  if (!race.delora) throw new Error("Race has no Delora quote for the chosen provider");
  return { group: race.group, output: race.delora.output, legs: race.delora.legs, provider: "delora" };
}

/** Why a raced token has no own route: a failed Settler guard, or no route found. */
const noOwnReason = (r: TokenRace): RouteDecision["reason"] =>
  r.settlerUnavailable ? "settler-unavailable" : "no-own-route";

/**
 * One `console.info` line per plan with every token's route decision, amounts
 * as strings, so a plan's routing can be read back from the console.
 */
function logRouteDecisions(decisions: RouteDecision[]): void {
  if (decisions.length === 0) return;
  console.info(
    "[routing] decisions",
    decisions.map(({ ownOut, deloraOut, ...d }) => ({
      ...d,
      ...(ownOut !== undefined ? { ownOut: ownOut.toString() } : {}),
      ...(deloraOut !== undefined ? { deloraOut: deloraOut.toString() } : {}),
    })),
  );
}

/**
 * Quotes a list of tokens toward `targetToken`, one quote per on-chain token
 * address (quotes are single-input). A group can contain multiple
 * `TokenAmount`s for the same address (different `provenance`, e.g. the
 * user's pre-existing USDC plus a CCTP claim output) — those legitimately
 * share a quote.
 *
 * With `race`, each group is quoted by our own Settler router and by Delora
 * ({@link raceTokens}); `chooseGroupShape` then picks every token's provider
 * and the group's execution shape, and each choice is logged in
 * `artifacts.routeDecisions`. Chains without Settler routes (Gnosis), and
 * callers without `race` (the Omnibridge legs), quote Delora only, as before.
 *
 * A token no provider can route to `targetToken` is skipped (logged, and
 * recorded in `artifacts.unroutable`) so the rest of the wallet can still be
 * consolidated; any other failure propagates so the plan fails loudly.
 *
 * Quoting is separated from step creation so planning can MEASURE the gas of
 * the quoted calls (via `eth_simulateV1`) and cap/drop native inputs before
 * committing the steps.
 */
async function fetchSwapQuoteGroups(
  tokensToSwap: TokenAmount[],
  targetToken: Omit<TokenAmount, "amount">,
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
  race?: RaceOptions,
): Promise<{ quoted: QuotedSwapGroup[]; shape: GroupShape }> {
  const quoted: QuotedSwapGroup[] = [];
  if (tokensToSwap.length === 0) return { quoted, shape: "mixed" };

  // Group same-address entries (EIP-55 normalised) into a single quote/step.
  const groups = new Map<Address, TokenAmount[]>();
  for (const token of tokensToSwap) {
    const key = getAddress(token.token);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [token]);
    } else {
      group.push(token);
    }
  }

  const skipUnroutable = (group: TokenAmount[], reason: string) => {
    log(`⚠️ [DEBUG] Skipping unroutable token ${group[0].symbol ?? group[0].token} -> ${targetToken.symbol}: ${reason}`);
    artifacts.unroutable.push(...group);
  };
  const { chainId, walletAddress } = tokensToSwap[0];

  if (!race || !SETTLER_ROUTE_CHAINS.includes(targetToken.chainId)) {
    for (const group of groups.values()) {
      try {
        const { output, legs } = await getSwapQuoteWithLegs(group, targetToken);
        quoted.push({ group, output, legs, provider: "delora" });
        if (race) {
          artifacts.routeDecisions.push({
            chainId,
            wallet: walletAddress,
            token: group[0].token,
            provider: "delora",
            deloraOut: output.amount,
            reason: "chain-unsupported",
          });
        }
      } catch (error) {
        if (isUnroutableTokenError(error)) {
          skipUnroutable(group, error instanceof Error ? error.message : "quote failed");
          if (race) {
            artifacts.routeDecisions.push({
              chainId,
              wallet: walletAddress,
              token: group[0].token,
              provider: "none",
              reason: "chain-unsupported",
            });
          }
          continue;
        }
        throw error;
      }
    }
    return { quoted, shape: "mixed" };
  }

  const races = await raceTokens([...groups.values()], targetToken, { maxFeePerGas: race.maxFeePerGas });
  const routable: TokenRace[] = [];
  for (const r of races) {
    if (r.own || r.delora) {
      routable.push(r);
      continue;
    }
    skipUnroutable(r.group, r.ownError ?? "no route from either provider");
    artifacts.routeDecisions.push(decisionFor(r, chainId, walletAddress, "none", noOwnReason(r)));
  }
  if (routable.length === 0) return { quoted, shape: "mixed" };

  const gasCostInOut = routable.some((r) => r.own)
    ? await gasCostInOutFor(targetToken.chainId, targetToken, race.maxFeePerGas)
    : () => 0n;
  // Extra CCTP mints only matter when an EOA-like group could burn per token.
  const destinationGasCostInOut =
    race.bridge === "cctp" && !isAtomicAccount(race.account) && routable.length > 1 && routable.every((r) => r.own)
      ? await gasCostInOutFor(race.destinationChainId, targetToken, race.destinationMaxFeePerGas)
      : () => 0n;
  const { shape, perToken } = chooseGroupShape({
    races: routable,
    account: race.account,
    chainId: targetToken.chainId,
    destinationChainId: race.destinationChainId,
    bridge: race.bridge,
    gasCostInOut,
    gasBudget: routeShapeGasBudget({
      bridge: race.bridge,
      gasCostInOut,
      atomicAccount: isAtomicAccount(race.account),
    }),
    destinationGasBudget: routeShapeDestinationGas(race.bridge),
    destinationGasCostInOut,
  });

  routable.forEach((r, i) => {
    const chosen = perToken[i];
    const stageOne = stageOneWinner(r, gasCostInOut);
    const reason: RouteDecision["reason"] = !r.own
      ? noOwnReason(r)
      : chosen !== stageOne
        ? "group-shape"
        : chosen === "own"
          ? "own-better"
          : "delora-better";
    artifacts.routeDecisions.push(decisionFor(r, chainId, walletAddress, chosen, reason));
    quoted.push(quotedFromRace(r, chosen, targetToken));
  });
  log(
    `🔍 [DEBUG] Route race on chain ${chainId} for ${walletAddress}: shape=${shape}, providers=${perToken.join(",")}`,
  );

  return { quoted, shape };
}

/**
 * Turns Delora-quoted swap groups into swap steps, retaining each step's
 * Delora legs in {@link PlanArtifacts} so `attachGasEstimates` can
 * batch-simulate the approval + verbatim quote calldata.
 *
 * @returns Output tokens (provenance-tagged) of the created steps
 */
function createSwapStepsFromQuotes(
  quoted: QuotedSwapGroup[],
  steps: TransactionStep[],
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
): TokenAmount[] {
  const outputTokens: TokenAmount[] = [];

  for (const { group, output, legs } of quoted) {
    const stepId = `step-${steps.length + 1}`;

    const outputTokenWithProvenance = {
      ...output,
      provenance: stepId, // Mark this token as coming from this swap step
    };

    steps.push({
      id: stepId,
      type: "swap",
      status: "pending",
      chainId: output.chainId,
      inputTokens: group as [TokenAmount, ...TokenAmount[]],
      outputToken: outputTokenWithProvenance,
      quotedAt: Date.now(),
    });
    artifacts.swapLegs.set(stepId, legs);

    outputTokens.push(outputTokenWithProvenance);

    log(`🔍 [DEBUG] Added swap step ${stepId} for ${group[0].symbol ?? group[0].token} -> ${output.symbol}`);
  }

  return outputTokens;
}

/** CCTP burn target of a route step that ends in a burn. */
type RouteBurn = { destinationChainId: number; mintRecipient: Address };

/** The own-quoted groups one route step will carry, and how it runs and ends. */
interface RouteUnit {
  entries: QuotedSwapGroup[];
  mode: RouteStepData["mode"];
  burn: RouteBurn | null;
}

/** A route step drafted from a {@link RouteUnit}, not yet numbered or added to the plan. */
type DraftRouteStep = TransactionStep & { route: RouteStepData };

/**
 * Drafts one `route` step over own-quoted groups (several only in `atomic`
 * mode, one leg per input token). A burn ending outputs the destination-chain
 * USDC after the CCTP fee, shaped like a bridge step's output so the
 * attestation and claim consume it the same way; a payout ending outputs the
 * route's output at the target wallet. {@link commitRouteStep} numbers it.
 */
async function draftRouteStep({ entries, mode, burn }: RouteUnit): Promise<DraftRouteStep> {
  const own = entries[0].own;
  if (!own) throw new Error("Route step needs an own quote");
  const chainId = entries[0].output.chainId;
  const total = entries.reduce((sum, q) => sum + q.output.amount, 0n);

  const legs: RouteStepData["legs"] = entries.map((q) => {
    if (!q.own) throw new Error("Route step needs an own quote");
    // Same-token entries (different provenance) share one leg quoted for their sum.
    const { provenance: _provenance, ...input } = q.group[0];
    return { input: { ...input, amount: q.group.reduce((sum, t) => sum + t.amount, 0n) }, route: q.own.route };
  });

  let outputToken: TokenAmount;
  let ending: RouteEnding;
  if (burn) {
    const bridgeFee = await getBridgeFee(total, chainId, burn.destinationChainId);
    outputToken = {
      token: USDC_ADDRESSES[burn.destinationChainId as keyof typeof USDC_ADDRESSES] as Address,
      amount: total - bridgeFee,
      chainId: burn.destinationChainId,
      walletAddress: burn.mintRecipient,
      symbol: "USDC",
      decimals: 6,
    };
    ending = { kind: "burn", ...burn };
  } else {
    const { provenance: _provenance, ...output } = entries[0].output;
    outputToken = { ...output, amount: total };
    ending = { kind: "payout", recipient: entries[0].output.walletAddress };
  }

  return {
    id: "",
    type: "route",
    status: "pending",
    chainId,
    inputTokens: entries.flatMap((q) => q.group) as [TokenAmount, ...TokenAmount[]],
    outputToken,
    quotedAt: Date.now(),
    route: { mode, settler: own.settler, legs, outputToken: own.route.tokenOut, ending },
  };
}

/** Numbers a drafted route step, tags its output's provenance and adds it to the plan. */
function commitRouteStep(
  draft: DraftRouteStep,
  steps: TransactionStep[],
  log: (...args: unknown[]) => void,
): TokenAmount {
  const stepId = `step-${steps.length + 1}`;
  const outputToken = { ...draft.outputToken, provenance: stepId };
  steps.push({ ...draft, id: stepId, outputToken });
  const { mode, ending } = draft.route;
  log(
    `🔍 [DEBUG] Added ${mode} route step ${stepId} (${ending.kind}) for ${draft.inputTokens.map((t) => t.symbol ?? t.token).join(", ")} -> ${outputToken.symbol}`,
  );
  return outputToken;
}

/**
 * Splits own-quoted groups bound for one atomic step so every step can order
 * its legs ({@link orderRouteLegs}): legs that route through each other's
 * input tokens move to their own single-leg atomic steps.
 */
function splitConflictingLegs(entries: QuotedSwapGroup[], log: (...args: unknown[]) => void): QuotedSwapGroup[][] {
  let rest = entries;
  const standalone: QuotedSwapGroup[][] = [];
  while (rest.length > 1) {
    try {
      orderRouteLegs(rest.map((q) => ({ token: q.group[0].token, hops: q.own?.route.hops ?? [] })));
      break;
    } catch (error) {
      if (!(error instanceof RouteLegConflictError)) throw error;
      const conflicting = (q: QuotedSwapGroup) => error.tokens.some((t) => isAddressEqual(t, q.group[0].token));
      log(`⚠️ [DEBUG] Atomic route legs conflict over ${error.tokens.join(", ")}; giving them their own route steps`);
      standalone.push(...rest.filter(conflicting).map((q) => [q]));
      rest = rest.filter((q) => !conflicting(q));
    }
  }
  return [...(rest.length > 0 ? [rest] : []), ...standalone];
}

/**
 * Checks the planned route steps by simulation before they join the plan: a
 * token that quotes but can't execute through Settler (transfer taxes,
 * transfer rules) is re-raced on Delora alone ({@link rerouteThroughDelora}).
 * A multi-leg step that reverts is simulated leg by leg, and only the legs
 * that revert alone leave it; if the rest still reverts together, each keeps a
 * single-leg step (each simulated fine alone). An RPC without `eth_simulateV1`
 * leaves the steps as planned.
 *
 * @returns The units with their drafts, reverting legs removed
 */
async function verifyRouteUnits(
  units: RouteUnit[],
  quoted: QuotedSwapGroup[],
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
): Promise<{ unit: RouteUnit; draft: DraftRouteStep }[]> {
  if (units.length === 0) return [];
  const drafts = await Promise.all(units.map(draftRouteStep));
  const results = await simulateRouteSteps(drafts);

  const verified: { unit: RouteUnit; draft: DraftRouteStep }[] = [];
  const reverting: QuotedSwapGroup[] = [];
  for (const [i, unit] of units.entries()) {
    if (results[i] !== "reverted") {
      verified.push({ unit, draft: drafts[i] });
      continue;
    }
    if (unit.entries.length === 1) {
      reverting.push(unit.entries[0]);
      continue;
    }
    const singles = unit.entries.map((q): RouteUnit => ({ ...unit, entries: [q] }));
    const singleDrafts = await Promise.all(singles.map(draftRouteStep));
    const singleResults = await simulateRouteSteps(singleDrafts);
    reverting.push(...unit.entries.filter((_, j) => singleResults[j] === "reverted"));
    const kept = singles.flatMap((single, j) =>
      singleResults[j] === "reverted" ? [] : [{ unit: single, draft: singleDrafts[j] }],
    );
    if (kept.length > 1) {
      const together: RouteUnit = { ...unit, entries: kept.map(({ unit: u }) => u.entries[0]) };
      const draft = await draftRouteStep(together);
      const [result] = await simulateRouteSteps([draft]);
      if (result !== "reverted") {
        verified.push({ unit: together, draft });
        continue;
      }
      log("⚠️ [DEBUG] Atomic route legs revert only together; giving each its own route step");
    }
    verified.push(...kept);
  }

  for (const entry of reverting) await rerouteThroughDelora(entry, quoted, artifacts, log);
  return verified;
}

/**
 * Re-races an own-quoted group whose route reverted in simulation on Delora
 * alone, replacing it in `quoted` (or dropping it as unroutable), and records
 * the token's decision as `own-sim-reverted`. A transient Delora failure also
 * drops the token (as `unquoted`, with a try-again warning) instead of failing the plan.
 */
async function rerouteThroughDelora(
  entry: QuotedSwapGroup,
  quoted: QuotedSwapGroup[],
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
): Promise<void> {
  const index = quoted.indexOf(entry);
  const first = entry.group[0];
  const { amount: _amount, provenance: _provenance, ...target } = entry.output;
  log(`⚠️ [DEBUG] Own route for ${first.symbol ?? first.token} reverts in simulation; re-quoting through Delora`);
  const decision = [...artifacts.routeDecisions]
    .reverse()
    .find(
      (d) =>
        d.chainId === first.chainId &&
        isAddressEqual(d.wallet, first.walletAddress) &&
        isAddressEqual(d.token, first.token) &&
        d.provider === "own",
    );
  const record = (provider: RouteDecision["provider"], deloraOut?: bigint) => {
    const update = { provider, reason: "own-sim-reverted" as const, ...(deloraOut !== undefined ? { deloraOut } : {}) };
    if (decision) Object.assign(decision, update);
    else {
      artifacts.routeDecisions.push({
        chainId: first.chainId,
        wallet: first.walletAddress,
        token: first.token,
        ownOut: entry.output.amount,
        ...update,
      });
    }
  };
  try {
    const { output, legs } = await getSwapQuoteWithLegs(entry.group, target);
    quoted[index] = { group: entry.group, output, legs, provider: "delora" };
    record("delora", output.amount);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "quote failed";
    if (isUnroutableTokenError(error)) {
      log(
        `⚠️ [DEBUG] Skipping unroutable token ${first.symbol ?? first.token} -> ${target.symbol}: own route reverts, Delora: ${reason}`,
      );
      artifacts.unroutable.push(...entry.group);
    } else {
      // A transient Delora failure (5xx, rate limit) here would otherwise fail
      // the whole plan over one token our route can't execute anyway. It isn't
      // a liquidity problem, so the user is told to retry instead.
      console.warn(
        `[routing] Dropping ${first.symbol ?? first.token} on chain ${first.chainId}: own route reverts in simulation and the Delora re-quote failed`,
        reason,
      );
      artifacts.unquoted.push(...entry.group);
    }
    quoted.splice(index, 1);
    record("none");
  }
}

/**
 * Creates a (chain, wallet) group's steps in its chosen shape:
 * - `atomic`: one atomic route step over every own-quoted token.
 * - `per-token-burn`: one allowance-holder route step per token, each burning.
 * - `swap-then-bridge` / `mixed`: own winners pay out to the wallet, Delora
 *   winners become swap steps. On an atomic account (`atomicAccount`) the own
 *   winners share one atomic payout step; otherwise each gets an
 *   allowance-holder route step.
 * Delora-quoted groups always become swap steps (a capped native can fall
 * back to Delora even inside an all-own shape). `burn` is the CCTP target
 * for the burning shapes, or null when the value stays on this chain.
 *
 * An atomic step's legs that route through each other's inputs get their own
 * single-leg steps ({@link splitConflictingLegs}), and every route step is
 * simulated first ({@link verifyRouteUnits}): an own route that reverts moves
 * to Delora.
 *
 * @returns Output tokens (provenance-tagged) of the created steps
 */
async function createStepsFromQuotes(
  quoted: QuotedSwapGroup[],
  shape: GroupShape,
  burn: RouteBurn | null,
  atomicAccount: boolean,
  steps: TransactionStep[],
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
): Promise<TokenAmount[]> {
  const atomicShape = shape === "atomic" || (shape === "mixed" && atomicAccount);
  const ownQuoted = quoted.filter((q) => q.provider === "own");
  const units: RouteUnit[] = atomicShape
    ? splitConflictingLegs(ownQuoted, log).map((entries) => ({
        entries,
        mode: "atomic",
        burn: shape === "atomic" ? burn : null,
      }))
    : ownQuoted.map((q) => ({
        entries: [q],
        mode: "allowance-holder",
        burn: shape === "per-token-burn" ? burn : null,
      }));
  const verified = await verifyRouteUnits(units, quoted, artifacts, log);

  const outputs: TokenAmount[] = [];
  if (atomicShape) {
    for (const { draft } of verified) outputs.push(commitRouteStep(draft, steps, log));
    outputs.push(
      ...createSwapStepsFromQuotes(
        quoted.filter((q) => q.provider === "delora"),
        steps,
        artifacts,
        log,
      ),
    );
    return outputs;
  }
  for (const q of quoted) {
    if (q.provider === "own") {
      const route = verified.find(({ unit }) => unit.entries[0] === q);
      if (route) outputs.push(commitRouteStep(route.draft, steps, log));
    } else {
      outputs.push(...createSwapStepsFromQuotes([q], steps, artifacts, log));
    }
  }
  return outputs;
}

/**
 * Sim ops for a quoted group, for native-capping gas measurement. Own routes
 * have no calldata at planning time, so they resolve through the budget
 * ladder, on the same `settler-route` budget execution reserves.
 */
function quotedSimOps(q: QuotedSwapGroup): SimOp[] {
  if (q.provider === "delora") return buildSwapLegSimOps(q.legs);
  return [
    ...(isAddressEqual(q.group[0].token, zeroAddress) ? [] : [{ op: "erc20-approval" as const }]),
    { op: "settler-route" },
  ];
}

/**
 * Applies the measured-gas native capping policy to a wallet's quoted swap
 * groups, mutating `quoted` in place:
 * - balance covers gas: cap the native input to `balance − measuredGas` when
 *   the selected amount would eat into the reserve, re-quoting that single
 *   leg once with the provider that won it (gas units for the same route are
 *   amount-insensitive, so the measured cost is NOT re-simulated — the unit
 *   buffer absorbs the delta). An own route that no longer quotes at the
 *   capped amount falls back to Delora.
 * - balance can't cover gas: refuse when the native is worthless dust and the
 *   wallet's only value ({@link throwNativeAmountTooSmall}); drop the dust
 *   when other value is present; keep the user's full amount otherwise —
 *   `reconcileGasGaps` sizes the top-up from the drafted steps.
 *
 * @returns The native `TokenAmount` the plan should consume, or null when the
 *   wallet has no native input among the quoted groups (or it was dropped)
 */
async function capNativeQuoteForGas(
  quoted: QuotedSwapGroup[],
  targetToken: Omit<TokenAmount, "amount">,
  measuredGasWei: bigint,
  nativeBalance: bigint,
  hasOtherValue: boolean,
  maxFeePerGas: bigint,
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
): Promise<TokenAmount | null> {
  const nativeIdx = quoted.findIndex((q) => q.group.some((t) => isAddressEqual(t.token, zeroAddress)));
  if (nativeIdx < 0) return null;

  const entry = quoted[nativeIdx];
  const nativeToken = entry.group.find((t) => isAddressEqual(t.token, zeroAddress)) as TokenAmount;
  const chainId = nativeToken.chainId;
  const walletAddress = nativeToken.walletAddress;
  const maxAffordable = nativeBalance > measuredGasWei ? nativeBalance - measuredGasWei : 0n;

  if (maxAffordable <= 0n) {
    // Wallet can't even cover gas.
    if (nativeToken.amount <= dustTopUpThreshold(nativeToken.amount, measuredGasWei, nativeBalance)) {
      if (!hasOtherValue) {
        // Dust native is the only thing on this wallet — refuse instead of
        // topping up gas to consolidate something worth less than the fees.
        throwNativeAmountTooSmall(chainId, walletAddress, nativeToken.amount, measuredGasWei);
      }
      // Other value is present. Drop the dust native from the swap;
      // reconcileGasGaps sizes the top-up for what remains.
      log(
        `🔍 [DEBUG] Dropping dust native on chain ${chainId} for ${walletAddress}: amount=${nativeToken.amount.toString()} <= gasCost=${measuredGasWei.toString()}`,
      );
      quoted.splice(nativeIdx, 1);
      return null;
    }
    // The native amount exceeds the gas to move it — keep the user's selected
    // amount; reconcileGasGaps records the deficit (amount + gas − balance).
    return nativeToken;
  }

  if (nativeToken.amount <= maxAffordable) return nativeToken;

  // Gas eats into the selected amount: cap and re-quote this single leg.
  log(
    `🔍 [DEBUG] Adjusting native token on chain ${chainId}: selected=${nativeToken.amount.toString()}, maxAffordable=${maxAffordable.toString()}, gasCost=${measuredGasWei.toString()}`,
  );
  const cappedToken = { ...nativeToken, amount: maxAffordable };
  if (entry.provider === "own") {
    const own = await getOwnQuote(cappedToken, targetToken, { maxFeePerGas }).catch(() => null);
    if (own) {
      quoted[nativeIdx] = {
        group: [cappedToken],
        output: { ...own.output, walletAddress: targetToken.walletAddress },
        legs: [],
        provider: "own",
        own,
      };
      return cappedToken;
    }
    log(`⚠️ [DEBUG] Capped native amount has no own route on chain ${chainId}; re-quoting through Delora`);
  }
  // The race logged our route for this token; correct the log when it falls back.
  const decision =
    entry.provider === "own"
      ? [...artifacts.routeDecisions]
          .reverse()
          .find(
            (d) =>
              d.chainId === chainId &&
              isAddressEqual(d.wallet, walletAddress) &&
              isAddressEqual(d.token, zeroAddress) &&
              d.provider === "own",
          )
      : undefined;
  try {
    const { output, legs } = await getSwapQuoteWithLegs([cappedToken], targetToken);
    quoted[nativeIdx] = { group: [cappedToken], output, legs, provider: "delora" };
    if (decision) Object.assign(decision, { provider: "delora", reason: "no-own-route" });
    return cappedToken;
  } catch (error) {
    if (isUnroutableTokenError(error)) {
      // The capped amount no longer routes (e.g. below Delora's minimum) —
      // treat like dust and drop it.
      log(`⚠️ [DEBUG] Capped native amount unroutable on chain ${chainId}; dropping native from the swap`);
      quoted.splice(nativeIdx, 1);
      if (decision) Object.assign(decision, { provider: "none", reason: "no-own-route" });
      return null;
    }
    throw error;
  }
}

/**
 * Creates swap and transfer steps to consolidate tokens to a target token at a target wallet
 *
 * This function handles the complete logic of converting and moving tokens:
 * 1. Swaps tokens with different addresses to the target token
 * 2. Creates transfer steps for tokens already at target token but wrong wallet
 * 3. Keeps tokens already at target token and target wallet (no action needed)
 *
 * @param tokens - Tokens to process (from one or multiple wallets on the same chain)
 * @param targetToken - Target token specification including wallet address
 * @param steps - Existing steps array to append to
 * @param log - Logging function for debug output
 * @param quotedSwaps - The tokens' quoted swap groups and the shape chosen for them
 * @returns Array of output tokens (swapped + transferred + staying)
 */
async function createSwapsAndTransfers(
  tokens: TokenAmount[],
  targetToken: DestinationToken,
  steps: TransactionStep[],
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
  quotedSwaps: { quoted: QuotedSwapGroup[]; shape: GroupShape; atomicAccount: boolean },
): Promise<TokenAmount[]> {
  const outputTokens: TokenAmount[] = [];

  // Tokens already at the destination token; the rest were quoted (and
  // gas-capped) by the caller.
  const alreadyTargetToken = tokens.filter((token) => isAddressEqual(token.token, targetToken.token));

  const { quoted, shape, atomicAccount } = quotedSwaps;
  if (quoted.length > 0) {
    log(
      `🔍 [DEBUG] Creating swap steps for ${quoted.length} token groups to ${targetToken.symbol} at wallet ${targetToken.walletAddress}`,
    );
    // The value stays on this chain: own routes pay out to the target wallet.
    outputTokens.push(...(await createStepsFromQuotes(quoted, shape, null, atomicAccount, steps, artifacts, log)));
  }

  // Handle tokens already at target token
  for (const token of alreadyTargetToken) {
    if (isAddressEqual(token.walletAddress, targetToken.walletAddress)) {
      // Already at target wallet - no action needed
      log(`🔍 [DEBUG] Token ${token.symbol} already destination token and at destination wallet, no action needed`);
      outputTokens.push(token);
    } else {
      // Same token, wrong wallet - needs transfer
      log(`🔍 [DEBUG] Token ${token.symbol} already destination token but needs transfer`);
      const stepId = `step-${steps.length + 1}`;

      const transferOutput: TokenAmount = {
        ...token,
        walletAddress: targetToken.walletAddress,
        provenance: stepId,
      };

      steps.push({
        id: stepId,
        type: "transfer",
        status: "pending",
        chainId: targetToken.chainId,
        inputTokens: [token],
        outputToken: transferOutput,
      });

      outputTokens.push(transferOutput);
    }
  }

  return outputTokens;
}

/**
 * Processes all swap operations for non-destination chains
 *
 * For each wallet on each non-destination chain:
 * 1. Swaps tokens that aren't the chain's bridge target to that target —
 *    USDC by default (CCTP), or the destination token's Omnibridge twin on a
 *    direct Gnosis route (`bridgeTargets` override)
 * 2. Collects tokens already at the bridge target
 *
 * On CCTP legs the swaps race our own Settler routes against Delora. The
 * winning shape may burn inside the route (`atomic`, `per-token-burn`): those
 * route steps output USDC already on the CCTP destination chain, so
 * `createBridgeSteps` passes them straight to the attestation.
 *
 * This function orchestrates the first phase of consolidation where tokens are
 * swapped to the bridgeable token before bridging.
 *
 * @param sourceTokens - Array of all source tokens
 * @param destinationToken - Final target token and chain
 * @param bridgeTargets - Per-chain overrides of the token to swap into before
 *   bridging (defaults to the chain's USDC)
 * @param log - Logging function for debug output
 * @returns Object containing swap steps and all tokens (swapped outputs + existing bridge-target tokens + destination chain tokens)
 *
 * @throws {Error} ExternalAPIError if any swap quote fails
 */
async function processChainWalletSwaps(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  gasCtx: GasContext,
  balances: NativeBalances,
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
  bridgeTargets?: Map<number, Omit<TokenAmount, "amount" | "walletAddress">>,
  accounts?: AccountsMap,
): Promise<{ steps: TransactionStep[]; tokens: TokenAmount[] }> {
  const steps: TransactionStep[] = [];
  const swappedTokens: TokenAmount[] = [];
  const tokensNotToSwap: TokenAmount[] = [];

  // Group tokens by chain and wallet
  const tokensByChainAndWallet = groupTokensByChainAndWallet(sourceTokens);

  log(
    "🔍 [DEBUG] Tokens grouped by chain and wallet:",
    tokensByChainAndWallet.map((tokens) => ({
      tokenCount: tokens.length,
      tokens: tokens.map((t) => ({
        symbol: t.symbol,
        amount: t.amount.toString(),
        token: t.token,
        wallet: t.walletAddress,
      })),
    })),
  );

  for (const tokens of tokensByChainAndWallet) {
    const { chainId, walletAddress } = tokens[0];
    const isDestChain = chainId === destinationToken.chainId;

    log(
      `🔍 [DEBUG] Processing chain ${chainId}, wallet ${walletAddress}, isDestChain: ${isDestChain}, tokens:`,
      tokens.map((t) => ({
        symbol: t.symbol,
        amount: t.amount.toString(),
        token: t.token,
      })),
    );

    const chainUSDC = USDC_ADDRESSES[chainId as keyof typeof USDC_ADDRESSES] as Address;
    const bridgeTarget = bridgeTargets?.get(chainId) ?? {
      token: chainUSDC,
      chainId,
      symbol: "USDC",
      decimals: 6,
    };
    const tokensToSwapToBridgeTarget: TokenAmount[] = [];
    const bridgeTargetAlreadyHere: TokenAmount[] = [];

    for (const token of tokens) {
      const isBridgeTarget = isAddressEqual(token.token, bridgeTarget.token);

      if (isDestChain) {
        // Destination chain tokens are processed by createFinalSwaps later
        tokensNotToSwap.push(token);
        continue;
      }

      if (isBridgeTarget) {
        // Already the bridgeable token — stays as-is but still needs to be bridged
        bridgeTargetAlreadyHere.push(token);
        tokensNotToSwap.push(token);
        continue;
      }

      tokensToSwapToBridgeTarget.push(token);
    }

    // Quote, measure, cap, then create the wallet's swap steps to the bridge target.
    if (!isDestChain && tokensToSwapToBridgeTarget.length > 0) {
      const bridgeTargetToken: Omit<TokenAmount, "amount"> = { ...bridgeTarget, walletAddress };

      // Omnibridge legs (Gnosis sources, and mainnet sources feeding a
      // Gnosis destination) relay through the Omnibridge, not CCTP.
      const isOmnibridgeLeg =
        chainId === gnosis.id || (chainId === mainnet.id && destinationToken.chainId === gnosis.id);
      // CCTP carries the value to the destination chain, or to the mainnet
      // hub when the destination is Gnosis.
      const cctpDestinationChainId = destinationToken.chainId === gnosis.id ? mainnet.id : destinationToken.chainId;
      // Own routes race Delora on CCTP legs. The mainnet swaps feeding the
      // Omnibridge stay on Delora; Gnosis itself has no Settler routes (and
      // logs as such).
      const race: RaceOptions | undefined =
        isOmnibridgeLeg && chainId !== gnosis.id
          ? undefined
          : {
              maxFeePerGas: gasCtx.maxFeePerGas[chainId] ?? 0n,
              destinationMaxFeePerGas: gasCtx.maxFeePerGas[cctpDestinationChainId] ?? 0n,
              account: routeAccountKind(accounts, walletAddress, chainId),
              destinationChainId: cctpDestinationChainId,
              bridge: "cctp",
            };
      const { quoted, shape } = await fetchSwapQuoteGroups(
        tokensToSwapToBridgeTarget,
        bridgeTargetToken,
        artifacts,
        log,
        race,
      );

      // Native capping runs on MEASURED gas: simulate the quoted swap calls
      // plus the upcoming bridge deposit (its amount is the quoted total) in
      // one eth_simulateV1 batch instead of trusting static budgets.
      const hasNative = quoted.some((q) => q.group.some((t) => isAddressEqual(t.token, zeroAddress)));
      if (hasNative) {
        const simOps: SimOp[] = quoted.flatMap(quotedSimOps);
        const totalBridged =
          quoted.reduce((sum, q) => sum + q.output.amount, 0n) +
          bridgeTargetAlreadyHere.reduce((sum, t) => sum + t.amount, 0n);
        if (totalBridged > 0n) {
          simOps.push(
            ...(isOmnibridgeLeg
              ? buildOmnibridgeSimOps(chainId, destinationToken.walletAddress, totalBridged, bridgeTarget.token)
              : buildBridgeSimOps(chainId, destinationToken.chainId, destinationToken.walletAddress, totalBridged)),
          );
        }
        // A Safe pays no gas from its own native balance (the owner EOA
        // funds execTransaction), so its native can be swapped in full — no
        // gas reserve is capped out of it.
        const gasReserveWei = isSafeAccount(accounts, walletAddress)
          ? 0n
          : await measureOpsGas(chainId, walletAddress, simOps, gasCtx.maxFeePerGas[chainId]);
        const nativeBalance = await getCachedNativeBalance(balances, chainId, walletAddress);
        const hasOtherValue = quoted.length > 1 || bridgeTargetAlreadyHere.length > 0;
        await capNativeQuoteForGas(
          quoted,
          bridgeTargetToken,
          gasReserveWei,
          nativeBalance,
          hasOtherValue,
          gasCtx.maxFeePerGas[chainId] ?? 0n,
          artifacts,
          log,
        );
      }
      // Wallets that can't cover their gas (native or not) are handled by
      // reconcileGasGaps after estimates are attached.

      // Burning shapes send the value straight to the CCTP destination, where
      // the outputs skip createBridgeSteps and join the attestation; the other
      // shapes leave it here for the wallet's bridge step.
      const burn: RouteBurn | null =
        shape === "atomic" || shape === "per-token-burn"
          ? { destinationChainId: cctpDestinationChainId, mintRecipient: destinationToken.walletAddress }
          : null;
      const swapOutputs = await createStepsFromQuotes(
        quoted,
        shape,
        burn,
        race ? isAtomicAccount(race.account) : false,
        steps,
        artifacts,
        log,
      );
      swappedTokens.push(...swapOutputs);
    }
  }

  return { steps, tokens: [...swappedTokens, ...tokensNotToSwap] };
}

/**
 * Creates CCTP bridge steps to transfer USDC from source chains to destination chain
 *
 * For each non-destination chain wallet:
 * 1. Calculates total USDC (existing + swap outputs)
 * 2. Gets bridge fee quote from CCTP
 * 3. Creates bridge step with dependencies on swap steps from that wallet
 *
 * @param steps - Previously created swap steps
 * @param tokens - Tokens containing USDC to bridge (from processChainWalletSwaps)
 * @param destinationToken - Final target token and chain
 * @param log - Logging function for debug output
 * @returns Object containing all steps (input + bridge) and bridged USDC tokens on dest chain
 *
 * @throws {Error} If bridge fee calculation fails
 */
async function createBridgeSteps(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  destinationToken: DestinationToken,
  log: (...args: unknown[]) => void,
): Promise<{ steps: TransactionStep[]; tokens: TokenAmount[] }> {
  const bridgedTokens: TokenAmount[] = [];
  const destChainUSDC = USDC_ADDRESSES[destinationToken.chainId as keyof typeof USDC_ADDRESSES] as Address;

  // Extract destination chain tokens
  const destinationChainTokens = tokens.filter((t) => t.chainId === destinationToken.chainId);
  // The rest are USDC tokens to bridge
  const usdcTokens = tokens.filter((t) => t.chainId !== destinationToken.chainId);

  // Group USDC tokens by chain and wallet
  const usdcTokensByChainAndWallet = groupTokensByChainAndWallet(usdcTokens);

  for (const usdcTokens of usdcTokensByChainAndWallet) {
    const { chainId, walletAddress } = usdcTokens[0];

    const inputTokens: TokenAmount[] = [];
    const deps: string[] = []; // Tokens from swap outputs come first (with dependencies), then existing USDC

    // Find which tokens are swap outputs and track their step IDs
    for (const token of usdcTokens) {
      // Check if this token has provenance from a swap step
      if (token.provenance) {
        // This is a swap output - add it first with dependency
        inputTokens.unshift(token);
        deps.unshift(token.provenance);
      } else {
        // This is existing USDC - add it after swap outputs
        inputTokens.push(token);
      }
    }

    // Calculate total amount
    const totalAmount = inputTokens.reduce((sum, t) => sum + t.amount, 0n);

    const bridgeFee = await getBridgeFee(totalAmount, chainId, destinationToken.chainId);
    const amountAfterFee = totalAmount - bridgeFee;

    const stepId = `step-${steps.length + 1}`;

    const bridgeOutput: TokenAmount = {
      token: destChainUSDC,
      amount: amountAfterFee,
      chainId: destinationToken.chainId,
      walletAddress: destinationToken.walletAddress,
      symbol: "USDC",
      decimals: 6,
      provenance: stepId, // Mark this token as coming from this bridge step
    };

    steps.push({
      id: stepId,
      type: "bridge",
      status: "pending",
      chainId,
      inputTokens: inputTokens as [TokenAmount, ...TokenAmount[]],
      outputToken: bridgeOutput,
    });

    bridgedTokens.push(bridgeOutput);

    log(
      `🔍 [DEBUG] Added bridge step ${stepId} for wallet ${walletAddress} on chain ${chainId}: ${deps.length} swap deps + ${inputTokens.length - deps.length} existing, total=${totalAmount.toString()}, amount=${amountAfterFee.toString()}, fee=${bridgeFee.toString()}`,
    );
  }

  return { steps, tokens: [...bridgedTokens, ...destinationChainTokens] };
}

/** Whether a step sends a CCTP message: a bridge step, or a route step ending in a burn. */
function isCctpBurnStep(step: TransactionStep): boolean {
  return step.type === "bridge" || (step.type === "route" && step.route?.ending.kind === "burn");
}

/**
 * Creates CCTP attestation and claim steps for bridged USDC
 *
 * CCTP requires two steps on the destination chain:
 * 1. Attestation: Verifies the bridge messages are valid (depends on all bridge steps)
 * 2. Claim: Actually receives the bridged USDC (depends on attestation)
 *
 * Both steps support partial dependencies, meaning they can proceed even if some
 * bridge transactions fail or are skipped.
 *
 * **Important:** This function creates exactly ONE attestation step per plan. Plans
 * must contain at most one attestation step, as attestations are stored in global
 * state metadata. This constraint is enforced by validation in planConsolidation().
 *
 * @param steps - All steps created so far (includes bridge steps)
 * @param tokens - Bridged USDC tokens on destination chain
 * @param destinationToken - Final target token and chain
 * @returns Object containing all steps (input + attestation + claim) and claim output token
 */
function createAttestationAndClaimSteps(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  destinationToken: DestinationToken,
): { steps: TransactionStep[]; tokens: TokenAmount[] } {
  // Burn-ending route steps send their own CCTP message, exactly like a bridge step.
  const bridgeSteps = steps.filter(isCctpBurnStep);

  if (bridgeSteps.length === 0) {
    return { steps, tokens };
  }

  const destChainUSDC = USDC_ADDRESSES[destinationToken.chainId as keyof typeof USDC_ADDRESSES] as Address;

  // Create attestation step
  const attestationStepId = `step-${steps.length + 1}`;
  steps.push({
    id: attestationStepId,
    type: "attestation",
    status: "pending",
    chainId: destinationToken.chainId,
    inputTokens: bridgeSteps.map((s) => s.outputToken) as [TokenAmount, ...TokenAmount[]],
    outputToken: {
      token: destChainUSDC,
      amount: bridgeSteps.reduce((sum, s) => sum + s.outputToken.amount, 0n),
      chainId: destinationToken.chainId,
      walletAddress: destinationToken.walletAddress,
      symbol: "USDC",
      decimals: 6,
      provenance: attestationStepId,
    },
  });

  // Create claim step
  const claimStepId = `step-${steps.length + 1}`;
  const totalBridged = bridgeSteps.reduce((sum, s) => sum + s.outputToken.amount, 0n);

  const claimOutput: TokenAmount = {
    token: destChainUSDC,
    amount: totalBridged,
    chainId: destinationToken.chainId,
    walletAddress: destinationToken.walletAddress,
    symbol: "USDC",
    decimals: 6,
    provenance: claimStepId, // Mark this token as coming from this claim step
  };

  steps.push({
    id: claimStepId,
    type: "claim",
    status: "pending",
    chainId: destinationToken.chainId,
    inputTokens: bridgeSteps.map((s) => s.outputToken) as [TokenAmount, ...TokenAmount[]],
    outputToken: claimOutput,
  });

  // Filter out bridged tokens (they're now claimed) and add the claim output
  // Bridged tokens have provenance from bridge steps - exclude them since they're being claimed
  const bridgeStepProvenance = new Set(bridgeSteps.map((s) => s.id));
  const destinationChainTokens = tokens.filter(
    (t) => t.chainId === destinationToken.chainId && !bridgeStepProvenance.has(t.provenance || ""),
  );
  return { steps, tokens: [...destinationChainTokens, claimOutput] };
}

/**
 * Creates the Gnosis egress leg (source Gnosis, destination elsewhere): per
 * Gnosis wallet one `gnosis-bridge` step relaying its bridgeable token into
 * the Omnibridge toward a single mainnet hub wallet, then exactly one
 * `gnosis-wait` (AMB signature collection) and one `gnosis-claim`
 * (executeSignatures on mainnet, releasing the mainnet token).
 *
 * On the fallback route the bridged token is USDC.e and the claim output is
 * mainnet USDC, so the downstream CCTP stages treat it like any other source
 * USDC: `createBridgeSteps` burns it toward the destination chain (or passes
 * it through when the destination IS mainnet). On a direct route the bridged
 * token is the destination token's Gnosis twin and the claim output IS the
 * destination token — no further swap on mainnet.
 *
 * @returns Tokens with the Gnosis entries replaced by the claim output
 */
async function createGnosisEgressSteps(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  hubWallet: Address,
  log: (...args: unknown[]) => void,
  route: GnosisDirectRoute | null = null,
): Promise<{ steps: TransactionStep[]; tokens: TokenAmount[] }> {
  const gnosisTokens = tokens.filter((t) => t.chainId === gnosis.id);
  if (gnosisTokens.length === 0) return { steps, tokens };
  const otherTokens = tokens.filter((t) => t.chainId !== gnosis.id);

  const claimSpec = route
    ? { token: route.pair.mainnetToken, symbol: route.symbol, decimals: route.decimals }
    : { token: USDC_ADDRESSES[mainnet.id] as Address, symbol: "USDC", decimals: 6 };
  const gnosisSideToken = route ? route.pair.gnosisToken : (USDC_ADDRESSES[gnosis.id] as Address);

  // The value floor for this leg runs in `planConsolidation` BEFORE any
  // Gnosis swaps are quoted, so a not-worth-it hop drops the Gnosis tokens
  // (with a warning) instead of failing here mid-pipeline.
  const totalAmount = gnosisTokens.reduce((sum, t) => sum + t.amount, 0n);

  const walletGroups = groupTokensByChainAndWallet(gnosisTokens);
  if (route) {
    await assertOmnibridgeMinPerTx(
      "egress",
      gnosisSideToken,
      route,
      walletGroups.map((g) => ({
        walletAddress: g[0].walletAddress,
        amount: g.reduce((sum, t) => sum + t.amount, 0n),
      })),
    );
  }

  const bridgeOutputs: TokenAmount[] = [];
  for (const walletTokens of walletGroups) {
    // Swap outputs first (with provenance), then pre-existing bridgeable
    // tokens — mirrors createBridgeSteps' dependency ordering.
    const inputTokens: TokenAmount[] = [];
    for (const token of walletTokens) {
      if (token.provenance) inputTokens.unshift(token);
      else inputTokens.push(token);
    }
    const amount = inputTokens.reduce((sum, t) => sum + t.amount, 0n);

    const stepId = `step-${steps.length + 1}`;
    const bridgeOutput: TokenAmount = {
      ...claimSpec,
      amount, // Omnibridge is fee-free 1:1
      chainId: mainnet.id,
      walletAddress: hubWallet,
      provenance: stepId,
    };
    steps.push({
      id: stepId,
      type: "gnosis-bridge",
      status: "pending",
      chainId: gnosis.id,
      inputTokens: inputTokens as [TokenAmount, ...TokenAmount[]],
      outputToken: bridgeOutput,
    });
    bridgeOutputs.push(bridgeOutput);

    log(
      `🔍 [DEBUG] Added gnosis-bridge step ${stepId} for wallet ${walletTokens[0].walletAddress}: amount=${amount.toString()} -> ${hubWallet} on mainnet`,
    );
  }

  const waitStepId = `step-${steps.length + 1}`;
  steps.push({
    id: waitStepId,
    type: "gnosis-wait",
    status: "pending",
    chainId: mainnet.id,
    inputTokens: [...bridgeOutputs] as [TokenAmount, ...TokenAmount[]],
    outputToken: {
      ...claimSpec,
      amount: totalAmount,
      chainId: mainnet.id,
      walletAddress: hubWallet,
      provenance: waitStepId,
    },
  });

  const claimStepId = `step-${steps.length + 1}`;
  const claimOutput: TokenAmount = {
    ...claimSpec,
    amount: totalAmount,
    chainId: mainnet.id,
    walletAddress: hubWallet,
    provenance: claimStepId,
  };
  steps.push({
    id: claimStepId,
    type: "gnosis-claim",
    status: "pending",
    chainId: mainnet.id,
    inputTokens: [...bridgeOutputs] as [TokenAmount, ...TokenAmount[]],
    outputToken: claimOutput,
  });

  log(`🔍 [DEBUG] Added gnosis-wait ${waitStepId} + gnosis-claim ${claimStepId}: total=${totalAmount.toString()}`);

  return { steps, tokens: [...otherTokens, claimOutput] };
}

/**
 * Creates the Gnosis ingress leg (destination Gnosis), mirroring the CCTP
 * shape: one `gnosis-bridge` step per mainnet wallet — every deposit
 * delivering to the same intermediate wallet on Gnosis — then exactly one
 * `gnosis-wait` that balance-watches the minted token there (no claim
 * transaction exists in this direction).
 *
 * A plan bridges exactly one token flavor. On the fallback route it is USDC,
 * relayed through the USDCTransmuter so USDC.e lands on Gnosis (its swap
 * into the destination token happens cheaply there). On a direct route it is
 * the destination token's mainnet twin: mainnet source assets were already
 * swapped into it by `processChainWalletSwaps`, and the CCTP-claimed hub
 * USDC joins them via a hub swap created here, so tokens never bridge
 * individually per flavor.
 *
 * @returns Tokens with the mainnet entries replaced by the wait output
 *   (bridged token at the intermediate wallet, ready for `createFinalSwaps`)
 */
async function createGnosisIngressSteps(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  intermediateWallet: Address,
  gasCtx: GasContext,
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
  route: GnosisDirectRoute | null = null,
): Promise<{ steps: TransactionStep[]; tokens: TokenAmount[] }> {
  let mainnetTokens = tokens.filter((t) => t.chainId === mainnet.id);
  if (mainnetTokens.length === 0) return { steps, tokens };
  const otherTokens = tokens.filter((t) => t.chainId !== mainnet.id);

  const mainnetUSDC = USDC_ADDRESSES[mainnet.id] as Address;
  const bridgeSpec = route
    ? { token: route.pair.mainnetToken, symbol: route.symbol, decimals: route.decimals }
    : { token: mainnetUSDC, symbol: "USDC", decimals: 6 };
  const deliveredSpec = route
    ? { token: route.pair.gnosisToken, symbol: route.symbol, decimals: route.decimals }
    : { token: USDC_ADDRESSES[gnosis.id] as Address, symbol: "USDC.e", decimals: 6 };

  // On a direct route the CCTP claim output is still USDC and needs the hub
  // swap into the twin; mainnet source assets are already the twin.
  const usdcToHubSwap = route ? mainnetTokens.filter((t) => isAddressEqual(t.token, mainnetUSDC)) : [];
  const usdcWalletGroups = groupTokensByChainAndWallet(usdcToHubSwap);
  const walletCount = new Set(mainnetTokens.map((t) => getAddress(t.walletAddress))).size;

  const hadCctpBridges = steps.some(isCctpBurnStep);
  const hopOps: OperationType[] = [
    ...(hadCctpBridges ? (["cctp-claim"] as OperationType[]) : []),
    ...usdcWalletGroups.flatMap(() => ["erc20-approval", "swap"] as OperationType[]),
    ...Array.from({ length: walletCount }).flatMap(() => ["erc20-approval", "omnibridge-relay"] as OperationType[]),
  ];
  // Value floor on the pre-hub-swap amounts — the entries may still be mixed
  // (claimed USDC + twin), which the USD-based check handles.
  await assertGnosisRouteWorthIt(
    [
      ...(usdcToHubSwap.length > 0
        ? [
            {
              token: mainnetUSDC,
              chainId: mainnet.id,
              decimals: 6,
              amount: usdcToHubSwap.reduce((sum, t) => sum + t.amount, 0n),
            },
          ]
        : []),
      ...(mainnetTokens.length > usdcToHubSwap.length
        ? [
            {
              token: bridgeSpec.token,
              chainId: mainnet.id,
              decimals: bridgeSpec.decimals,
              amount: mainnetTokens.filter((t) => !usdcToHubSwap.includes(t)).reduce((sum, t) => sum + t.amount, 0n),
            },
          ]
        : []),
    ],
    hopOps,
    gasCtx,
    "to",
    log,
  );

  // Hub swap: convert the claimed USDC into the twin at its holding wallet.
  // Fails loudly when Delora has no route — silently skipping would strand
  // the bridged USDC on mainnet.
  if (usdcWalletGroups.length > 0 && route) {
    const rest = mainnetTokens.filter((t) => !usdcToHubSwap.includes(t));
    const outputs: TokenAmount[] = [];
    for (const walletTokens of usdcWalletGroups) {
      const target: Omit<TokenAmount, "amount"> = {
        ...bridgeSpec,
        chainId: mainnet.id,
        walletAddress: walletTokens[0].walletAddress,
      };
      // The hub swap feeds the Omnibridge: Delora only, as before.
      const { quoted } = await fetchSwapQuoteGroups(walletTokens, target, artifacts, log);
      if (quoted.length === 0) {
        throw new Error(
          `PlanningError: No route to swap the bridged USDC to ${route.symbol} on Ethereum mainnet. Please try again later.`,
        );
      }
      outputs.push(...createSwapStepsFromQuotes(quoted, steps, artifacts, log));
    }
    mainnetTokens = [...rest, ...outputs];
  }

  const walletGroups = groupTokensByChainAndWallet(mainnetTokens);
  if (route) {
    await assertOmnibridgeMinPerTx(
      "ingress",
      bridgeSpec.token,
      route,
      walletGroups.map((g) => ({
        walletAddress: g[0].walletAddress,
        amount: g.reduce((sum, t) => sum + t.amount, 0n),
      })),
    );
  }

  const totalAmount = mainnetTokens.reduce((sum, t) => sum + t.amount, 0n);
  const bridgeOutputs: TokenAmount[] = [];
  for (const walletTokens of walletGroups) {
    const inputTokens: TokenAmount[] = [];
    for (const token of walletTokens) {
      if (token.provenance) inputTokens.unshift(token);
      else inputTokens.push(token);
    }
    const amount = inputTokens.reduce((sum, t) => sum + t.amount, 0n);

    const stepId = `step-${steps.length + 1}`;
    const bridgeOutput: TokenAmount = {
      ...deliveredSpec,
      amount, // Omnibridge is fee-free 1:1
      chainId: gnosis.id,
      walletAddress: intermediateWallet,
      provenance: stepId,
    };
    steps.push({
      id: stepId,
      type: "gnosis-bridge",
      status: "pending",
      chainId: mainnet.id,
      inputTokens: inputTokens as [TokenAmount, ...TokenAmount[]],
      outputToken: bridgeOutput,
    });
    bridgeOutputs.push(bridgeOutput);

    log(
      `🔍 [DEBUG] Added gnosis-bridge (ingress) step ${stepId} for wallet ${walletTokens[0].walletAddress}: amount=${amount.toString()} -> ${intermediateWallet} on Gnosis`,
    );
  }

  const waitStepId = `step-${steps.length + 1}`;
  const waitOutput: TokenAmount = {
    ...deliveredSpec,
    amount: totalAmount,
    chainId: gnosis.id,
    walletAddress: intermediateWallet,
    provenance: waitStepId,
  };
  steps.push({
    id: waitStepId,
    type: "gnosis-wait",
    status: "pending",
    chainId: gnosis.id,
    inputTokens: [...bridgeOutputs] as [TokenAmount, ...TokenAmount[]],
    outputToken: waitOutput,
  });

  log(`🔍 [DEBUG] Added gnosis-wait ${waitStepId} (ingress delivery watch): total=${totalAmount.toString()}`);

  return { steps, tokens: [...otherTokens, waitOutput] };
}

/**
 * Creates final swap steps to convert remaining tokens to the destination token on destination chain
 *
 * This is the last phase in consolidation when the destination token is not USDC.
 * It aggregates:
 * - USDC that was already on the destination chain
 * - USDC that was bridged and claimed from other chains
 *
 * Same-address USDC entries (pre-existing + claimed) share one swap step.
 * The final swaps depend on claim steps (if any bridges exist).
 *
 * @param steps - All steps created so far (swaps, bridges, attestation, claim)
 * @param tokens - Remaining tokens on destination chain (includes USDC that was already on the destination
 * chain and USDC that was bridged and claimed from other chains, among other tokens)
 * @param destinationToken - Final target token and chain
 * @param log - Logging function for debug output
 * @returns Object containing all steps (input + final swaps) and final output tokens
 *
 * @throws {Error} ExternalAPIError if swap quote fails
 */
async function createFinalSwaps(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  destinationToken: DestinationToken,
  gasCtx: GasContext,
  hasBridges: boolean,
  needsFinalTransfer: boolean,
  needsShield: boolean,
  balances: NativeBalances,
  artifacts: PlanArtifacts,
  log: (...args: unknown[]) => void,
  accounts?: AccountsMap,
): Promise<{ steps: TransactionStep[]; tokens: TokenAmount[] }> {
  log(
    "🔍 [DEBUG] createFinalSwaps called with tokens:",
    tokens.map((t) => ({
      symbol: t.symbol,
      amount: t.amount.toString(),
      token: t.token,
      wallet: t.walletAddress,
      provenance: t.provenance,
    })),
  );

  // Group tokens by chain and wallet
  const tokensByChainAndWallet = groupTokensByChainAndWallet(tokens);

  log(
    "🔍 [DEBUG] Tokens grouped by wallet (consolidated):",
    tokensByChainAndWallet.map((tokens) => ({
      tokenCount: tokens.length,
    })),
  );

  const allOutputTokens: TokenAmount[] = [];

  // Process each wallet - create swaps and transfers as needed
  for (const consolidatedTokens of tokensByChainAndWallet.values()) {
    const walletAddress = consolidatedTokens[0].walletAddress;

    log(
      `🔍 [DEBUG] Wallet ${walletAddress} - Processing ${consolidatedTokens.length} consolidated tokens`,
      consolidatedTokens.map((t) => ({
        symbol: t.symbol,
        amount: t.amount.toString(),
        token: t.token,
      })),
    );

    // Quote the wallet's final swaps at full amounts, then MEASURE the whole
    // dest-chain sequence (claim + swaps + transfer/shield) via eth_simulateV1
    // so native capping runs on real numbers (skipped when the destination
    // token IS native — the user wants to KEEP it). Wallets that can't cover
    // their gas are handled by reconcileGasGaps after estimates are attached.
    const tokensToProcess = [...consolidatedTokens];
    const destIsNative = isAddressEqual(destinationToken.token, zeroAddress);
    const destChainId = destinationToken.chainId;
    const isIntermediateWallet = isAddressEqual(walletAddress, destinationToken.walletAddress);

    // Only the wallet holding the consolidated token (the intermediate wallet,
    // i.e. destinationToken.walletAddress here) executes the final shield.
    const shieldsHere = needsShield && isIntermediateWallet;

    const tokensToSwap = tokensToProcess.filter((t) => !isAddressEqual(t.token, destinationToken.token));
    // Own routes race Delora here too, paying out to the destination wallet.
    const account = routeAccountKind(accounts, walletAddress, destChainId);
    const { quoted, shape } = await fetchSwapQuoteGroups(tokensToSwap, destinationToken, artifacts, log, {
      maxFeePerGas: gasCtx.maxFeePerGas[destChainId] ?? 0n,
      destinationMaxFeePerGas: gasCtx.maxFeePerGas[destChainId] ?? 0n,
      account,
      destinationChainId: destChainId,
      bridge: "none",
    });

    const hasNativeToCap =
      !destIsNative && quoted.some((q) => q.group.some((t) => isAddressEqual(t.token, zeroAddress)));
    if (hasNativeToCap) {
      const simOps: SimOp[] = [];
      if (hasBridges && isIntermediateWallet) {
        simOps.push({ op: "cctp-claim" });
      }
      // A Gnosis egress into a mainnet destination puts the Omnibridge claim
      // on this same wallet+chain — reserve its gas too.
      if (isIntermediateWallet && steps.some((s) => s.type === "gnosis-claim" && s.chainId === destChainId)) {
        simOps.push({ op: "omnibridge-claim" });
      }
      simOps.push(...quoted.flatMap(quotedSimOps));
      if (needsFinalTransfer && isIntermediateWallet) {
        simOps.push({ op: destIsNative ? "transfer-native" : "transfer-erc20" });
      }
      if (shieldsHere) {
        simOps.push({ op: "erc20-approval" }, { op: "shield" });
      }

      // Safe wallets don't fund gas from their own native (see
      // processChainWalletSwaps) — skip the gas reserve when capping.
      const gasReserveWei = isSafeAccount(accounts, walletAddress)
        ? 0n
        : await measureOpsGas(destChainId, walletAddress, simOps, gasCtx.maxFeePerGas[destChainId]);
      const nativeBalance = await getCachedNativeBalance(balances, destChainId, walletAddress);
      const hasOtherValue = tokensToProcess.length > 1;
      const cappedNative = await capNativeQuoteForGas(
        quoted,
        destinationToken,
        gasReserveWei,
        nativeBalance,
        hasOtherValue,
        gasCtx.maxFeePerGas[destChainId] ?? 0n,
        artifacts,
        log,
      );

      // Mirror the cap/drop into tokensToProcess so the transfer/keep split in
      // createSwapsAndTransfers stays consistent with the quoted groups.
      const nativeIdx = tokensToProcess.findIndex((t) => isAddressEqual(t.token, zeroAddress));
      if (nativeIdx >= 0) {
        if (cappedNative === null) {
          tokensToProcess.splice(nativeIdx, 1);
        } else {
          tokensToProcess[nativeIdx] = cappedNative;
        }
      }
    }

    // Use shared logic to create swaps and transfers
    const walletOutputs = await createSwapsAndTransfers(tokensToProcess, destinationToken, steps, artifacts, log, {
      quoted,
      shape,
      atomicAccount: isAtomicAccount(account),
    });

    allOutputTokens.push(...walletOutputs);
  }

  // Final consolidation - sum up all destination tokens at destination wallet
  const finalTokens = groupTokensByChainAndWallet(allOutputTokens).flat();

  log(
    "🔍 [DEBUG] Final tokens after consolidation:",
    finalTokens.map((t) => ({
      symbol: t.symbol,
      amount: t.amount.toString(),
      wallet: t.walletAddress,
    })),
  );

  return { steps, tokens: finalTokens };
}

async function createFinalTransfer(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  destinationToken: DestinationToken,
  log: (...args: unknown[]) => void,
): Promise<{ steps: TransactionStep[]; tokens: TokenAmount[] }> {
  const consolidatedTokens = groupTokensByChainAndWallet(tokens);

  // Validate that all tokens are at the same wallet, chain, and token address
  if (consolidatedTokens.length !== 1) {
    throw new Error("PlanningError: Final transfer step must have tokens from exactly one wallet and chain");
  }

  const tokensAtWallet = consolidatedTokens[0];
  if (tokensAtWallet.length === 0) {
    throw new Error("PlanningError: Final transfer step must have at least one token");
  }

  // Verify all tokens are the same token address
  const tokenAddress = tokensAtWallet[0].token;
  for (const token of tokensAtWallet) {
    if (token.token !== tokenAddress) {
      throw new Error("PlanningError: Final transfer step must have tokens of the same address");
    }
  }

  const stepId = `step-${steps.length + 1}`;

  // Calculate total amount from all tokens (they may have different provenances)
  const totalAmount = tokensAtWallet.reduce((sum, t) => sum + t.amount, 0n);
  const sourceWallet = tokensAtWallet[0].walletAddress;

  const transferOutput: TokenAmount = {
    ...tokensAtWallet[0],
    amount: totalAmount,
    walletAddress: destinationToken.walletAddress,
    provenance: stepId,
  };

  steps.push({
    id: stepId,
    type: "transfer",
    status: "pending",
    chainId: destinationToken.chainId,
    inputTokens: tokensAtWallet as [TokenAmount, ...TokenAmount[]],
    outputToken: transferOutput,
  });

  log(
    `🔍 [DEBUG] Added transfer step ${stepId} from wallet ${sourceWallet} to ${destinationToken.walletAddress} with ${tokensAtWallet.length} input token(s) totaling ${totalAmount.toString()}`,
  );

  return { steps, tokens: [transferOutput] };
}

/** What a payment asks of planning: who gets paid and how much. */
export type PaymentRequest = { recipient: Address; amount: bigint };

/**
 * Refuses a payment that can't be planned safely: it gathers where its money comes from (the same Safe, or a connected
 * wallet that isn't one), never at the recipient, and pays a public address.
 */
function assertPaymentUsable(
  scope: RunScope,
  destinationToken: DestinationToken,
  connectedWallets: readonly Address[],
  accounts: AccountsMap | undefined,
  payment: PaymentRequest,
): void {
  const holding = destinationToken.walletAddress;
  if (payment.amount <= 0n) throw new Error("PlanningError: The payment amount must be greater than 0.");
  if (destinationToken.railgunAddress !== undefined) {
    throw new Error("PlanningError: A payment can't go to a Railgun (0zk) address.");
  }
  if (isAddressEqual(payment.recipient, zeroAddress)) {
    throw new Error("PlanningError: Choose a recipient for this payment.");
  }
  if (isAddressEqual(payment.recipient, holding)) {
    throw new Error("PlanningError: Choose a different recipient. This is already your wallet.");
  }
  if (scope.kind === "safe") {
    if (!isAddressEqual(holding, scope.safe)) {
      throw new Error(`PlanningError: A payment from Safe ${scope.safe} can only gather in that Safe.`);
    }
    return;
  }
  if (isSafeAccount(accounts, holding)) {
    throw new Error("PlanningError: A payment from your wallets can't gather in a Safe.");
  }
  if (!connectedWallets.some((w) => isAddressEqual(w, holding))) {
    throw new Error(`PlanningError: The wallet that gathers the payment (${holding}) is not connected.`);
  }
}

/**
 * Appends the payment: one transfer of exactly `payment.amount` from the holding wallet to the recipient. Its inputs
 * are everything gathered into the holding wallet for that token on that chain, so what's left over stays there.
 * Throws {@link PaymentShortfallError} when that falls short; the amount is never lowered to fit (native coins with
 * something gathered: see planConsolidation, after gas estimates). `nativeFee` is what sending a native coin costs.
 */
async function createPaymentStep(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  destinationToken: DestinationToken,
  payment: PaymentRequest,
  nativeFee: () => Promise<bigint>,
  log: (...args: unknown[]) => void,
): Promise<TransactionStep> {
  const { token, chainId, symbol, decimals, walletAddress: holding } = destinationToken;
  const gathered = tokens.filter(
    (t) => t.chainId === chainId && isAddressEqual(t.token, token) && isAddressEqual(t.walletAddress, holding),
  );
  const elsewhere = tokens.filter((t) => !gathered.includes(t));
  if (elsewhere.length > 0) {
    log("⚠️ [DEBUG] Payment: tokens that didn't reach the holding wallet aren't counted:", elsewhere);
  }
  if (gathered.length === 0) {
    // Nothing arrived: all of it is missing, and for a native coin the fee for sending it too.
    const fee = isAddressEqual(token, zeroAddress) ? await nativeFee() : 0n;
    throw new PaymentShortfallError(payment.amount + fee, { symbol, decimals, chainId });
  }

  const stepId = `step-${steps.length + 1}`;
  const step: TransactionStep = {
    id: stepId,
    type: "transfer",
    status: "pending",
    chainId,
    inputTokens: gathered as [TokenAmount, ...TokenAmount[]],
    outputToken: {
      token,
      chainId,
      symbol,
      decimals,
      ...(destinationToken.name === undefined ? {} : { name: destinationToken.name }),
      amount: payment.amount,
      walletAddress: payment.recipient,
      provenance: stepId,
    },
    exactAmount: payment.amount,
  };
  const have = gatheredAmount(step, plannedResults(steps), steps);
  // A native payment also needs the fee for sending it; that's checked once the fee is measured, so the missing
  // amount is said once and in full.
  if (!isAddressEqual(token, zeroAddress) && have < payment.amount) {
    throw new PaymentShortfallError(payment.amount - have, { symbol, decimals, chainId });
  }
  steps.push(step);
  log(
    `🔍 [DEBUG] Added payment ${stepId}: ${payment.amount.toString()} from ${holding} to ${payment.recipient}, gathered ${have.toString()}`,
  );
  return step;
}

/**
 * Appends the final Railgun shield step: deposits the consolidated ERC20 held
 * by the intermediate wallet into the RailgunSmartWallet, credited to
 * `railgunAddress`. The output reflects the 0.25% protocol shield fee.
 * The output token's `walletAddress` stays the public holder — the private
 * recipient is recorded on the step's `railgunAddress`.
 */
function createShieldStep(
  steps: TransactionStep[],
  tokens: TokenAmount[],
  railgunAddress: string,
  log: (...args: unknown[]) => void,
): { steps: TransactionStep[]; tokens: TokenAmount[] } {
  const consolidatedTokens = groupTokensByChainAndWallet(tokens);

  if (consolidatedTokens.length !== 1) {
    throw new Error("PlanningError: Shield step must have tokens from exactly one wallet and chain");
  }

  const tokensAtWallet = consolidatedTokens[0];
  if (tokensAtWallet.length === 0) {
    throw new Error("PlanningError: Shield step must have at least one token");
  }

  const tokenAddress = tokensAtWallet[0].token;
  for (const token of tokensAtWallet) {
    if (!isAddressEqual(token.token, tokenAddress)) {
      throw new Error("PlanningError: Shield step must have tokens of the same address");
    }
  }

  const stepId = `step-${steps.length + 1}`;
  const totalAmount = tokensAtWallet.reduce((sum, t) => sum + t.amount, 0n);

  const shieldOutput: TokenAmount = {
    ...tokensAtWallet[0],
    amount: getShieldedAmountAfterFee(totalAmount),
    provenance: stepId,
  };

  steps.push({
    id: stepId,
    type: "shield",
    status: "pending",
    chainId: tokensAtWallet[0].chainId,
    inputTokens: tokensAtWallet as [TokenAmount, ...TokenAmount[]],
    outputToken: shieldOutput,
    railgunAddress,
  });

  log(
    `🔍 [DEBUG] Added shield step ${stepId} from wallet ${tokensAtWallet[0].walletAddress} to ${railgunAddress}: total=${totalAmount.toString()}, after fee=${shieldOutput.amount.toString()}`,
  );

  return { steps, tokens: [shieldOutput] };
}

/**
 * Builds gas-topup (and optional gas-topup-wait) steps that refuel wallets which
 * couldn't cover their own gas during pipeline construction.
 *
 * Funding source preference:
 *   1. Destination wallet on the destination chain (if it has enough native beyond its own needs). Left out when it
 *      isn't connected: it can't sign.
 *   2. Otherwise the richest source across ALL supported chains × executor wallets.
 *   A candidate only spends what `firm` leaves over: its gas in a consolidation (native it moves is shrunk by the
 *   executor at run time), all it needs on that chain in a payment plan (reconcileGasGaps' requirements).
 *
 * Per gap, we get a refuel quote (Gas.zip, Delora fallback) sized to deliver exactly
 * the deficit (cross-chain),
 * or schedule a same-chain native transfer (when source and gap share a chain).
 *
 * @returns Empty array when there are no gaps; one or two steps otherwise.
 */
async function createGasTopUpSteps(
  gaps: GasGaps,
  firm: Map<string, bigint>,
  intermediateWallet: Address | undefined,
  destinationToken: DestinationToken,
  executorAddresses: Set<Address>,
  log: (...args: unknown[]) => void,
  accounts?: AccountsMap,
): Promise<TransactionStep[]> {
  if (gaps.size === 0) return [];

  const gapEntries = [...gaps.values()];

  // Try a sequence of source candidates in priority order. For each candidate we
  // get the actual refuel quotes (they include provider fees and cross-token rates)
  // and accept the candidate only if its usable balance covers the total deposit.
  const destChainId = destinationToken.chainId;
  const destChain = chains[destChainId as keyof typeof chains];
  const candidates: { chainId: number; address: Address; balance: bigint; label: string }[] = [];

  // A Safe can't fund top-ups: the gas-topup step sends native via a plain
  // EOA transaction, and routing it through an N-of-M round isn't worth it.
  if (destChain && intermediateWallet && !isSafeAccount(accounts, intermediateWallet)) {
    const destBalance = await getNativeBalance(
      destChain,
      intermediateWallet,
      transports?.[destChainId as keyof typeof transports],
    );
    candidates.push({
      chainId: destChainId,
      address: getAddress(intermediateWallet) as Address,
      balance: destBalance,
      label: `destination wallet ${intermediateWallet} on ${destChain.name}`,
    });
  }

  // Build the full fallback candidate set from on-chain native balances. We
  // sort non-L1 pairs by USD value of the native balance — comparing raw wei
  // across chains is wrong because natives have wildly different prices and
  // decimals: e.g. 5 POL (5e18 wei ≈ $1) would otherwise outrank 0.5 ETH
  // (5e17 wei ≈ $1500). Mainnet pairs sort to the bottom regardless, because
  // bridging gas *out of* L1 is expensive. When Delora has no price for a chain
  // (or the fetch fails), that pair gets `usd = 0` and tie-breaks by raw
  // balance, matching the previous behavior so the sort never makes things
  // worse.
  const executorPairs = [...executorAddresses].flatMap((addr) =>
    SUPPORTED_CHAINS.map((c) => [c, addr] as [number, Address]),
  );
  const fallbackBalances = (
    await Promise.all(
      executorPairs.map(async ([chainId, address]) => {
        const chain = chains[chainId as keyof typeof chains];
        if (!chain) return null;
        const balance = await getNativeBalance(chain, address, transports?.[chainId as keyof typeof transports]);
        return balance > 0n ? { chainId, address: getAddress(address) as Address, balance, chain } : null;
      }),
    )
  ).filter(<T>(x: T | null): x is T => x !== null);

  const uniqueChains = [...new Set(fallbackBalances.map((b) => b.chainId))];
  const priceMap = await fetchDeloraPrices(uniqueChains.map((chainId) => ({ chainId, token: zeroAddress })));

  const sortedFallbacks = fallbackBalances
    .map((b) => {
      const priceUsd = priceMap.get(deloraPriceKey(b.chainId, zeroAddress)) ?? 0;
      const usd = priceUsd * Number(formatUnits(b.balance, b.chain.nativeCurrency.decimals));
      return { ...b, usd, isMainnet: b.chainId === mainnet.id };
    })
    .sort((a, b) => {
      if (a.isMainnet !== b.isMainnet) return a.isMainnet ? 1 : -1;
      if (a.usd !== b.usd) return b.usd - a.usd;
      return a.balance > b.balance ? -1 : a.balance < b.balance ? 1 : 0;
    });

  for (const fallback of sortedFallbacks) {
    const isDup = candidates.some((c) => c.chainId === fallback.chainId && isAddressEqual(c.address, fallback.address));
    if (isDup) continue;
    candidates.push({
      chainId: fallback.chainId,
      address: fallback.address,
      balance: fallback.balance,
      label: `richest source ${fallback.address} on ${fallback.chain.name}`,
    });
  }

  if (candidates.length === 0) {
    throw new Error("PlanningError: No wallet with native balance found to fund gas top-up");
  }

  let resolved: {
    source: { chainId: number; address: Address; balance: bigint };
    sourceChain: (typeof chains)[keyof typeof chains];
    destinations: { chainId: number; address: Address; amountWei: string; depositRequired: bigint }[];
    totalDeposit: bigint;
  } | null = null;
  let lastError: Error | null = null;

  for (const candidate of candidates) {
    const sourceChain = chains[candidate.chainId as keyof typeof chains];
    if (!sourceChain) continue;

    // Only what the candidate doesn't need itself on that chain (see `firm`).
    const sourceOwnNeed = firm.get(gapKey(candidate.chainId, candidate.address)) ?? 0n;
    const sourceUsableBalance = candidate.balance > sourceOwnNeed ? candidate.balance - sourceOwnNeed : 0n;

    // Cheap lower bound BEFORE any quotes: a cross-chain refuel is never
    // quoted below the destination chain's Delora floor, and the deposit
    // always exceeds the delivered amount. When source and destination share
    // a native currency that floor is directly comparable to the candidate's
    // balance, so a dust candidate is skipped without spending two quote
    // requests per gap to learn what the floor already told us. Pairs with
    // different natives (e.g. POL→ETH) aren't comparable and still quote.
    const sourceSymbol = sourceChain.nativeCurrency.symbol;
    let comparableDepositFloor = 0n;
    for (const gap of gapEntries) {
      if (gap.chainId === candidate.chainId) {
        if (!isAddressEqual(gap.walletAddress, candidate.address)) comparableDepositFloor += gap.deficitWei;
        continue;
      }
      const gapChain = chains[gap.chainId as keyof typeof chains];
      if (gapChain && gapChain.nativeCurrency.symbol === sourceSymbol) {
        comparableDepositFloor += flooredDeloraTarget(gap.chainId, gap.deficitWei);
      }
    }
    if (sourceUsableBalance < comparableDepositFloor) {
      log(
        `🔍 [DEBUG] Gas top-up: ${candidate.label} can't reach the refuel floor (${comparableDepositFloor.toString()} wei), skipping without quoting`,
      );
      lastError = new Error(
        `PlanningError: Insufficient funds for gas top-up. Wallet ${candidate.address} on ${sourceChain.name} cannot cover the minimum refuel amount.`,
      );
      continue;
    }

    const destinations: { chainId: number; address: Address; amountWei: string; depositRequired: bigint }[] = [];

    let candidateError: Error | null = null;
    for (const gap of gapEntries) {
      if (gap.chainId === candidate.chainId && isAddressEqual(gap.walletAddress, candidate.address)) {
        continue;
      }

      if (gap.chainId === candidate.chainId) {
        destinations.push({
          chainId: gap.chainId,
          address: gap.walletAddress,
          amountWei: gap.deficitWei.toString(),
          depositRequired: gap.deficitWei,
        });
        continue;
      }

      try {
        const quote = await getGasRefuelQuote(
          candidate.chainId,
          gap.chainId,
          gap.deficitWei,
          candidate.address,
          gap.walletAddress,
        );
        destinations.push({
          chainId: gap.chainId,
          address: gap.walletAddress,
          amountWei: gap.deficitWei.toString(),
          depositRequired: quote.depositWei,
        });
      } catch (error) {
        const gapChain = chains[gap.chainId as keyof typeof chains];
        const chainName = gapChain ? (gapChain as { name: string }).name : String(gap.chainId);
        candidateError = new Error(
          `PlanningError: You don't have enough gas on ${chainName} and no gas refuel route (Gas.zip or Delora) is available right now. Please try again later or manually top up gas on that network. (${error instanceof Error ? error.message : String(error)})`,
        );
        break;
      }
    }

    if (candidateError) {
      lastError = candidateError;
      continue;
    }

    if (destinations.length === 0) {
      // All gaps were for the candidate itself. The candidate can't fund its own
      // deficit (the gap exists precisely because it lacks the funds), so try the
      // next candidate.
      log(`🔍 [DEBUG] Gas top-up: ${candidate.label} can only fund itself, trying next candidate`);
      continue;
    }

    const totalDeposit = destinations.reduce((sum, d) => sum + d.depositRequired, 0n);

    if (sourceUsableBalance < totalDeposit) {
      const symbol = sourceChain.nativeCurrency.symbol;
      const decimals = sourceChain.nativeCurrency.decimals;
      const balanceFormatted = formatUnits(sourceUsableBalance, decimals);
      const neededFormatted = formatUnits(totalDeposit, decimals);
      lastError = new Error(
        `PlanningError: Insufficient funds for gas top-up. Wallet ${candidate.address} on ${sourceChain.name} has ${balanceFormatted} ${symbol} available but needs ${neededFormatted} ${symbol}.`,
      );
      log(`🔍 [DEBUG] Gas top-up: ${candidate.label} can't cover total deposit, trying next candidate`);
      continue;
    }

    log(`🔍 [DEBUG] Gas top-up: funding from ${candidate.label}`);
    resolved = {
      source: { chainId: candidate.chainId, address: candidate.address, balance: candidate.balance },
      sourceChain,
      destinations,
      totalDeposit,
    };
    break;
  }

  if (!resolved) {
    throw lastError ?? new Error("PlanningError: No funding source available for gas top-up");
  }

  const { source, sourceChain, destinations, totalDeposit } = resolved;

  const gasTopUpStepId = "step-gas-topup";
  const gasTopUpWaitStepId = "step-gas-topup-wait";

  const inputToken: TokenAmount = {
    token: zeroAddress,
    amount: totalDeposit,
    chainId: source.chainId,
    walletAddress: source.address,
    symbol: sourceChain.nativeCurrency.symbol,
    decimals: sourceChain.nativeCurrency.decimals,
  };

  const outputToken: TokenAmount = {
    ...inputToken,
    provenance: gasTopUpStepId,
  };

  const gasTopUpDestinations = destinations.map((d) => ({
    chainId: d.chainId,
    address: d.address,
    amountWei: d.amountWei,
  }));

  const gasTopUpStep: TransactionStep = {
    id: gasTopUpStepId,
    type: "gas-topup",
    status: "pending",
    chainId: source.chainId,
    inputTokens: [inputToken],
    outputToken,
    gasTopUpDestinations,
  };

  const hasCrossChain = destinations.some((d) => d.chainId !== source.chainId);

  if (!hasCrossChain) {
    log(
      `🔍 [DEBUG] Gas top-up: created 1 step (same-chain only) for ${destinations.length} destinations, total deposit: ${totalDeposit.toString()} wei`,
    );
    return [gasTopUpStep];
  }

  const gasTopUpWaitStep: TransactionStep = {
    id: gasTopUpWaitStepId,
    type: "gas-topup-wait",
    status: "pending",
    chainId: source.chainId,
    inputTokens: [outputToken],
    outputToken: { ...outputToken, provenance: gasTopUpWaitStepId },
    gasTopUpDestinations,
  };

  log(
    `🔍 [DEBUG] Gas top-up: created steps for ${destinations.length} destinations, total deposit: ${totalDeposit.toString()} wei`,
  );

  return [gasTopUpStep, gasTopUpWaitStep];
}

/** Step types whose calls the step wallet itself signs (Safe path candidates). */
const SAFE_EXECUTABLE_TYPES = new Set<TransactionStep["type"]>([
  "swap",
  "route",
  "bridge",
  "transfer",
  "gnosis-bridge",
  "shield",
]);

/**
 * Base execTransaction overhead plus per-signature verification cost, added
 * on top of the measured inner-call gas for Safe-executed steps. Conservative
 * constants — the real number is re-estimated via eth_estimateGas at send
 * time; this only keeps planning-side reservations from undershooting.
 */
const SAFE_EXEC_BASE_GAS = 45_000n;
const SAFE_EXEC_PER_SIGNATURE_GAS = 8_000n;

/**
 * ERC-4337 wrapper overhead (EntryPoint handleOps + account signature
 * verification) on top of the measured inner-call gas, once per bundle.
 * Conservative; the wallet re-estimates at send time.
 */
const SMART_EXEC_BASE_GAS = 100_000n;

/**
 * Tags steps whose input wallet is a Safe or an ERC-4337 smart wallet with
 * the execution marker the executor dispatches on, and groups independent
 * same-(chain, account) steps into atomic batches by provenance: a step joins
 * the current open group when none of its inputs were produced by a member of
 * that group (an intra-group dependency means the amount doesn't exist until
 * the group executes, so the dependent step starts the next group). Batched
 * steps execute as ONE on-chain submission — a Safe MultiSend or an EIP-5792
 * atomic bundle, one signature round — and succeed/fail/retry together.
 * Smart accounts only form multi-member groups on chains reporting atomic
 * capability: sequential bundles can't give the all-or-nothing semantics
 * batch groups assume.
 *
 * Claim steps (`claim`/`gnosis-claim`) are deliberately not tagged for Safes:
 * CCTP's `receiveMessage` (via Multicall3) and Omnibridge's
 * `executeSignatures` are permissionless, so the owner EOA runs them directly
 * and co-signers are never bothered. (Smart-account claims route by sender at
 * the send-calls layer regardless of tags — the account signs synchronously,
 * so there's no ceremony to skip.)
 */
export function tagExecutionSteps(steps: TransactionStep[], accounts: AccountsMap | undefined): void {
  if (!accounts) return;

  type BatchGroup = { batchId: string; chainId: number; wallet: string; memberIds: Set<string> };
  let openGroup: BatchGroup | null = null;

  for (const step of steps) {
    const wallet = step.inputTokens[0]?.walletAddress;
    if (!wallet || !SAFE_EXECUTABLE_TYPES.has(step.type)) continue;
    const account = accountFor(accounts, wallet);
    if (account.kind === "eoa") continue;
    if (!deployedOn(account, step.chainId)) {
      // assertAccountChainConsistency rejects this plan; keep the pass total.
      continue;
    }

    // Only swaps and transfers share a batch: their calls are pure and their
    // outputs attributable from one receipt's logs. Bridge and Omnibridge
    // steps persist per-step side effects (burn tx hashes feeding the
    // attestation, delivery baselines), route steps are one Settler
    // transaction each (an atomic one is already the whole group's batch),
    // and shield is gated off — each gets a singleton group. (Final swaps never feed a transfer: they pay out
    // directly to the destination wallet, so intra-group dependencies simply
    // don't arise between swaps and transfers.)
    const atomicCapable = account.kind === "safe" || atomicOn(account, step.chainId);
    // A payment is always sent on its own.
    const canShareGroup =
      (step.type === "swap" || step.type === "transfer") && atomicCapable && step.exactAmount === undefined;
    const current: BatchGroup | null = openGroup;
    const dependsOnOpenGroup =
      current !== null &&
      step.inputTokens.some((input) => input.provenance !== undefined && current.memberIds.has(input.provenance));
    const sameGroupTarget =
      current !== null && current.chainId === step.chainId && current.wallet === wallet.toLowerCase();

    const group: BatchGroup =
      canShareGroup && current !== null && sameGroupTarget && !dependsOnOpenGroup
        ? current
        : {
            batchId: `${account.kind}-batch-${step.id}`,
            chainId: step.chainId,
            wallet: wallet.toLowerCase(),
            memberIds: new Set<string>(),
          };
    openGroup = canShareGroup ? group : null;
    group.memberIds.add(step.id);

    if (account.kind === "safe") {
      const deployment = account.deployments[step.chainId];
      step.execution = {
        via: "safe",
        safeAddress: account.address,
        ownerAddress: account.ownerAddress,
        threshold: deployment.threshold,
        safeVersion: deployment.version,
        batchId: group.batchId,
      };
    } else {
      step.execution = {
        via: "smart",
        smartAddress: account.address,
        atomic: atomicOn(account, step.chainId),
        batchId: group.batchId,
      };
    }
  }
}

/**
 * Adds the account wrapper's gas (Safe execTransaction, or the ERC-4337
 * EntryPoint dispatch) to tagged steps, once per batch group (a group is one
 * on-chain submission). Runs after `attachGasEstimates` so the measured
 * inner-call figures stay intact.
 */
function addExecutionGasOverhead(steps: TransactionStep[]): void {
  const chargedBatches = new Set<string>();
  for (const step of steps) {
    if (!step.execution || !step.estimatedGas) continue;
    if (chargedBatches.has(step.execution.batchId)) continue;
    chargedBatches.add(step.execution.batchId);
    const overheadUnits =
      step.execution.via === "safe"
        ? SAFE_EXEC_BASE_GAS + SAFE_EXEC_PER_SIGNATURE_GAS * BigInt(step.execution.threshold)
        : SMART_EXEC_BASE_GAS;
    step.estimatedGas = {
      ...step.estimatedGas,
      gasUnits: step.estimatedGas.gasUnits + overheadUnits,
      gasCostWei: step.estimatedGas.gasCostWei + overheadUnits * step.estimatedGas.maxFeePerGas,
    };
  }
}

/**
 * Final invariant over the drafted plan: every token that sits at a Safe's or
 * a smart wallet's address must sit on a chain where that account has a
 * controlled, verified deployment. This is the single guarantee that such an
 * address is never used as a CCTP mintRecipient, Omnibridge receiver,
 * transfer target, or top-up destination on a chain where the account doesn't
 * exist — regardless of which code path produced the token.
 */
function assertAccountChainConsistency(steps: TransactionStep[], accounts: AccountsMap | undefined): void {
  if (!accounts) return;
  for (const step of steps) {
    for (const token of [...step.inputTokens, step.outputToken]) {
      const account = accountFor(accounts, token.walletAddress);
      if (account.kind !== "eoa" && !controlledOn(account, token.chainId)) {
        const chainName = chains[token.chainId as keyof typeof chains]?.name ?? `chain ${token.chainId}`;
        const label = account.kind === "safe" ? "Safe" : "smart wallet";
        const prefix = account.kind === "safe" ? "SafeNotDeployedError" : "SmartAccountNotDeployedError";
        throw new Error(
          `${prefix}: Plan step ${step.id} would route ${token.symbol} to ${label} ${token.walletAddress} ` +
            `on ${chainName}, where it has no controlled deployment.`,
        );
      }
    }
    if (step.type === "gas-topup") {
      for (const destination of step.gasTopUpDestinations ?? []) {
        const account = accountFor(accounts, destination.address);
        if (account.kind === "safe") {
          throw new Error(
            `PlanningError: Gas top-up targets Safe ${destination.address} — top-ups must target the owner EOA.`,
          );
        }
        // Smart wallets ARE refuelable — but only where deployed.
        if (account.kind === "smart" && !deployedOn(account, destination.chainId)) {
          throw new Error(
            `SmartAccountNotDeployedError: Gas top-up targets smart wallet ${destination.address} on chain ` +
              `${destination.chainId}, where it has no verified deployment.`,
          );
        }
      }
    }
  }
}

/**
 * Final invariant over the drafted plan: every step spends from a wallet of the run's scope, and what it brings stays
 * in one or goes to the `receiver`. So a Safe's money never rests in another wallet, and a Safe never works for
 * accounts. Gas top-ups are left out: they move an account's own coin to pay fees.
 */
function assertStaysInScope(
  steps: TransactionStep[],
  accounts: AccountsMap | undefined,
  scope: RunScope,
  receiver: Address,
): void {
  const isHolder = (wallet: Address) => holdersForScope([wallet], accounts, scope).length > 0;
  for (const step of steps) {
    if (step.type === "gas-topup" || step.type === "gas-topup-wait") continue;
    const { walletAddress: to } = step.outputToken;
    const outside =
      step.inputTokens.find((t) => !isHolder(t.walletAddress))?.walletAddress ??
      (isHolder(to) || isAddressEqual(to, receiver) ? undefined : to);
    if (outside) {
      throw new Error(
        scope.kind === "safe"
          ? `PlanningError: Plan step ${step.id} would use ${outside}, but money from Safe ${scope.safe} can't go through another wallet.`
          : `PlanningError: Plan step ${step.id} would use Safe ${outside}, which can only receive in this run.`,
      );
    }
  }
}

/**
 * Fast path for plans whose every source token is already the destination token
 * on the destination chain — used only when there's a single source wallet or
 * the destination wallet is connected and not a Safe (other multi-source plans
 * still need the intermediate-wallet aggregation handled by the general
 * pipeline).
 *
 * Emits one transfer per source row directly to the destination, plus an
 * optional gas-topup when a source wallet can't cover its own transfer gas.
 * Avoids the multi-chain gas context, intermediate-wallet resolution, and the
 * swap/bridge/claim phases that would all be no-ops here.
 */
async function planTransferOnly(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  connectedWallets: readonly Address[],
  log: (...args: unknown[]) => void,
  accounts: AccountsMap | undefined,
  scope: RunScope,
  onProgress?: OnPlanningProgress,
  held?: readonly HeldNative[],
): Promise<TransactionStep[]> {
  const destChainId = destinationToken.chainId;
  const destIsNative = isAddressEqual(destinationToken.token, zeroAddress);
  const transferOp: OperationType = destIsNative ? "transfer-native" : "transfer-erc20";
  onProgress?.("gas-data");
  const gasCtx = await buildGasContext([destChainId]);
  const balances = await balancesWithout(held);
  const steps: TransactionStep[] = [];

  // One transfer step per source row (mirrors createSwapsAndTransfers). Group
  // by source wallet so one balance check covers every transfer that wallet
  // signs.
  const byWallet = groupTokensByChainAndWallet(sourceTokens);

  for (const walletTokens of byWallet) {
    const sourceWallet = walletTokens[0].walletAddress;

    if (isAddressEqual(sourceWallet, destinationToken.walletAddress)) {
      log(`🔍 [DEBUG] Transfer-only: ${walletTokens.length} row(s) already at destination ${sourceWallet}, skipping`);
      continue;
    }

    const ops: OperationType[] = walletTokens.map(() => transferOp);
    const gasCost = await estimateChainGasCosts(destChainId, ops, gasCtx.maxFeePerGas[destChainId]);
    const nativeBalance = await getCachedNativeBalance(balances, destChainId, sourceWallet);
    // A Safe source pays no gas from its own native (the owner EOA funds
    // execTransaction), so nothing is reserved out of the transfer amount.
    const gasReserveWei = isSafeAccount(accounts, sourceWallet) ? 0n : gasCost.totalGasCost;

    let processedTokens: TokenAmount[] = walletTokens;

    if (destIsNative) {
      const totalAmount = walletTokens.reduce((sum, t) => sum + t.amount, 0n);
      const maxAffordable = nativeBalance > gasReserveWei ? nativeBalance - gasReserveWei : 0n;

      if (maxAffordable <= 0n) {
        // Wallet can't cover its own gas. Refuse a sole dust transfer;
        // otherwise keep the amount — reconcileGasGaps sizes the top-up.
        if (totalAmount <= dustTopUpThreshold(totalAmount, gasReserveWei, nativeBalance)) {
          throwNativeAmountTooSmall(destChainId, sourceWallet, totalAmount, gasReserveWei);
        }
      } else if (totalAmount > maxAffordable) {
        // Cap the last row by the overshoot so enough native is left for gas.
        const overshoot = totalAmount - maxAffordable;
        processedTokens = [...walletTokens];
        const last = processedTokens.length - 1;
        processedTokens[last] = {
          ...processedTokens[last],
          amount: processedTokens[last].amount - overshoot,
        };
        log(
          `🔍 [DEBUG] Transfer-only: capped native amount on ${sourceWallet}: total=${totalAmount.toString()} → ${maxAffordable.toString()} (gas=${gasCost.totalGasCost.toString()})`,
        );
      }
    }
    // Gas-poor wallets are topped up via reconcileGasGaps below.

    for (const token of processedTokens) {
      const stepId = `step-${steps.length + 1}`;
      const transferOutput: TokenAmount = {
        ...token,
        walletAddress: destinationToken.walletAddress,
        provenance: stepId,
      };
      steps.push({
        id: stepId,
        type: "transfer",
        status: "pending",
        chainId: destChainId,
        inputTokens: [token],
        outputToken: transferOutput,
      });
    }
  }

  // Measure first (batched eth_simulateV1 with ladder fallback), then size
  // top-ups from the measured deficits.
  tagExecutionSteps(steps, accounts);
  onProgress?.("gas-estimation");
  await attachGasEstimates(steps, gasCtx);
  addExecutionGasOverhead(steps);
  let { gaps, requirements, gasOnly } = await reconcileGasGaps(steps, balances, log, accounts);

  // Same preference as planConsolidation: a funded connected EOA submits the
  // Safe's execTransaction before any refuel is considered.
  if (
    gaps.size > 0 &&
    (await assignSafeExecutors(steps, gaps, requirements, connectedWallets, accounts, balances, log))
  ) {
    ({ gaps, requirements, gasOnly } = await reconcileGasGaps(steps, balances, log, accounts));
  }

  let finalSteps = steps;
  if (gaps.size > 0) {
    onProgress?.("gas-topups");
    const executorAddresses = new Set<Address>();
    // The receiver can be anyone. It only pays for gas when it, or the owner of a Safe, is connected.
    const destinationExecutor = executorFor(accounts, destinationToken.walletAddress);
    const canDestinationPay = connectedWallets.some((wallet) => isAddressEqual(wallet, destinationExecutor));
    if (canDestinationPay) executorAddresses.add(getAddress(destinationExecutor) as Address);
    for (const step of steps) {
      if (step.inputTokens[0]?.walletAddress) {
        executorAddresses.add(getAddress(stepGasPayer(step, accounts)) as Address);
      }
    }
    const gasTopUpSteps = await createGasTopUpSteps(
      gaps,
      withHeld(gasOnly, held),
      canDestinationPay ? destinationToken.walletAddress : undefined,
      destinationToken,
      executorAddresses,
      log,
      accounts,
    );
    await attachGasEstimates(gasTopUpSteps, gasCtx);
    finalSteps = [...gasTopUpSteps, ...steps];
  }

  assertAccountChainConsistency(finalSteps, accounts);
  assertStaysInScope(finalSteps, accounts, scope, destinationToken.walletAddress);
  return finalSteps;
}

/**
 * Plans a complete multi-chain token consolidation by generating transaction steps
 *
 * This is the main planning function that orchestrates the entire consolidation process:
 *
 * **Planning Flow:**
 * 1. Validates inputs (token limits, chain support, amounts)
 * 2. Groups tokens by chain and wallet for efficient processing
 * 3. Creates swap steps to convert tokens to USDC or destination token
 * 4. Creates bridge steps to transfer USDC across chains via CCTP
 * 5. Creates attestation and claim steps for bridged USDC
 * 6. Creates final swap step if destination is not USDC
 * 7. Validates plan constraints (at most one attestation step)
 *
 * **Strategy:**
 * - Tokens are first swapped to USDC on their source chains
 * - USDC is bridged to destination chain using Circle's CCTP
 * - On destination chain, USDC is swapped to final token (if needed)
 * - Steps are bundled when they can execute in parallel
 *
 * **Constraints:**
 * - Plans must contain at most one attestation step (enforced by validation)
 * - This ensures attestations stored in global state metadata don't conflict
 *
 * @param sourceTokens - Array of tokens to consolidate (max 50)
 * @param destinationToken - Final target token and chain for consolidation
 * @param connectedWallets - Wallets that are available for signing
 * @param log - Optional logging function for debug output
 * @returns Array of transaction steps with dependencies and bundling information
 *
 * @throws {Error} PlanningError - Invalid inputs, too many tokens, or multiple attestation steps
 * @throws {Error} UnsupportedRouteError - Unsupported chain
 * @throws {Error} ExternalAPIError - Swap quote or bridge fee request failed
 *
 * @example
 * const steps = await planConsolidation(
 *   [
 *     { token: "0x...", amount: 100n, chainId: 1, ... },    // ETH on Ethereum
 *     { token: "0x...", amount: 50n, chainId: 8453, ... },  // USDC on Base
 *   ],
 *   { token: "0x...", chainId: 8453, symbol: "WETH", ... }, // Target: WETH on Base
 *   [WALLET1, WALLET2], // Wallets that are available for signing
 *   console.log
 * );
 * // Returns: [swap1, swap2, bridge, attestation, claim, finalSwap]
 */
export async function planConsolidation(
  sourceTokens: TokenAmount[],
  destinationToken: DestinationToken,
  connectedWallets: readonly Address[],
  log: (...args: unknown[]) => void = () => {},
  accounts?: AccountsMap,
  warnings?: string[],
  onProgress?: OnPlanningProgress,
  payment?: PaymentRequest,
  held?: readonly HeldNative[],
): Promise<TransactionStep[]> {
  onProgress?.("gas-data");

  // One Safe per run, or accounts only. Screens keep them apart too, but
  // planning doesn't count on it. ERC-4337 smart wallets mix freely with EOAs:
  // they're the same user's connected, synchronously-signing wallets; their
  // only hard rule is deployed-chains-only, enforced per address.
  const scope = assertOneScope(sourceTokens, accounts);
  const safeMode = scope.kind === "safe";

  // Validate inputs
  if (payment) assertPaymentUsable(scope, destinationToken, connectedWallets, accounts, payment);
  validateInputs(sourceTokens, destinationToken, connectedWallets, log);
  await assertAccountsUsable(sourceTokens, destinationToken, connectedWallets, accounts, payment?.recipient);

  // Railgun (0zk) destination: everything consolidates to an intermediate
  // connected wallet first, then a final `shield` step deposits the token into
  // the Railgun contract. There is no public destination wallet. Contract
  // wallets can shield too — the shield private key is an ephemeral
  // encryption key, not a depositor signature (see railgun-shield.ts): a
  // Safe's key derives from the connected owner EOA, a smart wallet gets a
  // random one, and the shield transaction itself is sent by the depositor
  // account through its own transport.
  const isRailgun = destinationToken.railgunAddress !== undefined;

  // Fast path: when every source is already the destination token on the
  // destination chain, the plan is pure transfers — no swap/bridge/claim is
  // possible. Skip intermediate-wallet resolution, multi-chain gas context, and
  // the swap/bridge/claim phases, doing one native-balance check per source
  // wallet on the destination chain.
  //
  // We still defer to the general pipeline when destination is not connected
  // (or a Safe, which only receives) AND there are multiple source wallets: in that case the intermediate-wallet
  // step is what aggregates funds to a single final transfer, which is the
  // existing UX. Railgun destinations always need the general pipeline (the
  // plan must end with a shield step, never plain transfers).
  // A payment always takes the general pipeline: this shortcut plans no step for money already in place.
  const isTransferOnly =
    !payment &&
    !isRailgun &&
    sourceTokens.every(
      (t) => t.chainId === destinationToken.chainId && isAddressEqual(t.token, destinationToken.token),
    );
  if (isTransferOnly) {
    const sourceWalletSet = new Set(sourceTokens.map((t) => getAddress(t.walletAddress)));
    const destConnected = holdersForScope(connectedWallets, accounts, scope).some((w) =>
      isAddressEqual(w, destinationToken.walletAddress),
    );
    if (sourceWalletSet.size === 1 || destConnected) {
      return planTransferOnly(sourceTokens, destinationToken, connectedWallets, log, accounts, scope, onProgress, held);
    }
  }

  // Gnosis has no CCTP: its bridge leg routes through Ethereum mainnet via the
  // Omnibridge (egress when Gnosis is a source, ingress when it's the
  // destination), so those plans also need mainnet gas data and an EOA hub.
  const isGnosisDest = destinationToken.chainId === gnosis.id;
  let sourceHasGnosis = sourceTokens.some((t) => t.chainId === gnosis.id);
  let needsMainnetHub =
    (sourceHasGnosis && !isGnosisDest) || (isGnosisDest && sourceTokens.some((t) => t.chainId !== gnosis.id));

  // The Omnibridge is a multi-token bridge, so when the destination token
  // itself is registered on it, the Gnosis hop bridges that token directly
  // instead of routing value through USDC: egress to a mainnet destination
  // swaps everything on Gnosis (cheap) into the token's Gnosis twin and
  // bridges it, skipping the expensive mainnet swap. Ingress activates only
  // when mainnet SOURCE assets exist — they swap into the token's mainnet
  // twin (a mainnet swap they'd need on any route) and any CCTP-claimed USDC
  // joins them via a hub swap, so the plan bridges one token flavor and
  // destination-token holdings never round-trip through USDC. Without
  // mainnet sources, CCTP value stays USDC through the hop and swaps on
  // Gnosis instead.
  let omniDirectRoute: GnosisDirectRoute | null = null;
  const wantsDirectRoute =
    (sourceHasGnosis && !isGnosisDest && destinationToken.chainId === mainnet.id) ||
    (isGnosisDest && sourceTokens.some((t) => t.chainId === mainnet.id));
  if (wantsDirectRoute && !isAddressEqual(destinationToken.token, zeroAddress)) {
    try {
      const pair = await resolveOmnibridgeTokenPair(destinationToken.token, destinationToken.chainId);
      if (pair) {
        // Omnibridge twins share decimals (the bridged deployment copies the
        // native token's), so one symbol/decimals pair describes both sides.
        omniDirectRoute = { pair, symbol: destinationToken.symbol, decimals: destinationToken.decimals };
        log(
          `🔍 [DEBUG] Direct Omnibridge route for ${destinationToken.symbol}: gnosis=${pair.gnosisToken} <-> mainnet=${pair.mainnetToken}`,
        );
      }
    } catch (error) {
      log(`⚠️ [DEBUG] Omnibridge counterpart lookup failed, falling back to the USDC route: ${String(error)}`);
    }
  }

  // Build gas context for all involved chains (fetches gas prices + native token prices)
  const allChainIds = [
    ...new Set([
      ...sourceTokens.map((t) => t.chainId),
      destinationToken.chainId,
      ...(needsMainnetHub ? [mainnet.id] : []),
    ]),
  ];
  const gasCtx = await buildGasContext(allChainIds);

  // Egress value floor, evaluated BEFORE any Gnosis swaps are quoted: the
  // routed value can never exceed the Gnosis holdings' spot value, so when
  // that already can't justify the mainnet hop, drop the Gnosis tokens with a
  // warning and consolidate the rest — unless they're all the plan has, in
  // which case the hard reject stands. (Ingress keeps its hard reject inside
  // `createGnosisIngressSteps`: the hop IS the route to the destination.)
  if (sourceHasGnosis && !isGnosisDest) {
    const gnosisSources = sourceTokens.filter((t) => t.chainId === gnosis.id);
    const hopOps: OperationType[] = ["omnibridge-claim"];
    if (destinationToken.chainId !== mainnet.id) hopOps.push("cctp-approval", "cctp-burn");
    const shortfall = await gnosisRouteShortfall(
      gnosisSources.map((t) => ({ token: t.token, chainId: t.chainId, decimals: t.decimals, amount: t.amount })),
      hopOps,
      gasCtx,
      log,
    );
    if (shortfall) {
      const message = gnosisFloorMessage(shortfall, "from");
      if (gnosisSources.length === sourceTokens.length) {
        throw new Error(`PlanningError: ${message} Add more value or deselect the Gnosis tokens.`);
      }
      warnings?.push(`Gnosis tokens not included: ${message.charAt(0).toLowerCase()}${message.slice(1)}`);
      log(`⚠️ [DEBUG] Dropping ${gnosisSources.length} Gnosis token(s) below the hop value floor: ${message}`);
      sourceTokens = sourceTokens.filter((t) => t.chainId !== gnosis.id);
      sourceHasGnosis = false;
      // Not a Gnosis destination here, so no other leg needs the mainnet hub
      // or the (egress-flavored) direct Omnibridge route.
      needsMainnetHub = false;
      omniDirectRoute = null;
    }
  }

  // Native balances observed while drafting (reused by reconcileGasGaps) and
  // planning-side simulation artifacts (Delora quote calldata per swap step).
  const balances = await balancesWithout(held);
  const artifacts = emptyPlanArtifacts();

  // Find a suitable intermediate wallet using gas estimation
  onProgress?.("wallets");
  const intermediateWallet = await resolveIntermediateWallet(
    sourceTokens,
    destinationToken,
    connectedWallets,
    gasCtx,
    balances,
    isRailgun,
    accounts,
    scope,
    needsMainnetHub,
  );

  // The intermediate target is a plain public token spec — drop the railgun
  // marker so swap/bridge outputs aren't tagged with it.
  const { railgunAddress, ...publicDestination } = destinationToken;
  const intermediateToken = { ...publicDestination, walletAddress: intermediateWallet };

  // The Omnibridge hop's mainnet steps (claim/deposit/burn) are signed by the
  // intermediate wallet on mainnet — a chain assertAccountsUsable may not
  // cover. A Safe whose money this is must therefore be controlled on mainnet
  // too, or the route is rejected with an actionable error.
  if (needsMainnetHub) {
    await assertAccountUsableOnChain(intermediateWallet, mainnet.id, accounts).catch((error) => {
      const kind = accountFor(accounts, intermediateWallet).kind;
      if (kind !== "eoa") {
        const label = kind === "safe" ? "Safe" : "smart wallet";
        throw new Error(
          `PlanningError: This route needs an Ethereum mainnet hop, but ${label} ${intermediateWallet} isn't ` +
            `deployed (or controlled by your connected owner) there. ` +
            (kind === "safe"
              ? "Keep this Safe's tokens on Gnosis and those on other networks apart."
              : "Pick an EOA destination or a non-Gnosis route."),
        );
      }
      throw error;
    });
  }

  // Per-chain bridge-target overrides for a direct Omnibridge route: on
  // egress the Gnosis side swaps into the destination token's Gnosis twin,
  // on ingress the mainnet side swaps into its mainnet twin. Every other
  // chain keeps swapping to USDC for CCTP.
  const bridgeTargets = new Map<number, Omit<TokenAmount, "amount" | "walletAddress">>();
  if (omniDirectRoute) {
    const { pair, symbol, decimals } = omniDirectRoute;
    if (isGnosisDest) {
      bridgeTargets.set(mainnet.id, { token: pair.mainnetToken, chainId: mainnet.id, symbol, decimals });
    } else {
      bridgeTargets.set(gnosis.id, { token: pair.gnosisToken, chainId: gnosis.id, symbol, decimals });
    }
  }

  // Build consolidation pipeline (native amounts gas-adjusted per wallet)
  onProgress?.("swap-quotes");
  let { steps, tokens } = await processChainWalletSwaps(
    sourceTokens,
    intermediateToken,
    gasCtx,
    balances,
    artifacts,
    log,
    bridgeTargets,
    accounts,
  );

  onProgress?.("bridge-fees");
  if (sourceHasGnosis && !isGnosisDest) {
    // Egress: the Gnosis-side bridgeable token (USDC.e, or the destination
    // token's twin on a direct route) exits through the Omnibridge to the hub
    // wallet on mainnet; the claim output then joins the stages below.
    ({ steps, tokens } = await createGnosisEgressSteps(steps, tokens, intermediateWallet, log, omniDirectRoute));
  }

  if (isGnosisDest) {
    // Ingress: the CCTP stages run unchanged but converge on a mainnet hub
    // token instead of the (CCTP-less) Gnosis destination; the Omnibridge then
    // carries the hub value to Gnosis — as USDC via the transmuter on the
    // fallback route, or as the destination token's mainnet twin on a direct
    // route (the claimed hub USDC is hub-swapped into the twin so the plan
    // bridges a single token flavor). Gnosis-held tokens stay aside — they're
    // already on the destination chain and have no CCTP route.
    const gnosisHeldTokens = tokens.filter((t) => t.chainId === gnosis.id);
    const hubToken: DestinationToken = {
      token: USDC_ADDRESSES[mainnet.id] as Address,
      chainId: mainnet.id,
      walletAddress: intermediateWallet,
      symbol: "USDC",
      decimals: 6,
    };
    ({ steps, tokens } = await createBridgeSteps(
      steps,
      tokens.filter((t) => t.chainId !== gnosis.id),
      hubToken,
      log,
    ));
    ({ steps, tokens } = createAttestationAndClaimSteps(steps, tokens, hubToken));
    onProgress?.("final-swaps");
    ({ steps, tokens } = await createGnosisIngressSteps(
      steps,
      tokens,
      intermediateWallet,
      gasCtx,
      artifacts,
      log,
      omniDirectRoute,
    ));
    tokens = [...tokens, ...gnosisHeldTokens];
  } else {
    ({ steps, tokens } = await createBridgeSteps(steps, tokens, intermediateToken, log));
    ({ steps, tokens } = createAttestationAndClaimSteps(steps, tokens, intermediateToken));
  }

  // Whether the intermediate wallet performs a CCTP claim on the destination
  // chain (false when the destination is Gnosis — that claim runs on mainnet).
  const hasBridges = !isGnosisDest && steps.some(isCctpBurnStep);
  const needsFinalTransfer = !isRailgun && !isAddressEqual(intermediateWallet, destinationToken.walletAddress);

  // Safe mode with a distinct destination: the final swaps pay out DIRECTLY
  // to the destination wallet (Delora quotes support a recipient other than
  // the sender — the same mechanism the intermediate flow relies on). The
  // Safe executes the swap, so custody stays on the Safe until the router
  // delivers; value that's already the destination token is moved by the
  // transfer steps `createSwapsAndTransfers` emits toward the same target.
  // Both step kinds batch into the Safe's final MultiSend, and no trailing
  // `createFinalTransfer` (with its floor/dust trade-offs) is needed at all.
  // Not for a payment: everything is gathered first, then the exact amount goes.
  const deliversDirectly = safeMode && needsFinalTransfer && payment === undefined;
  const finalTarget = deliversDirectly ? { ...publicDestination } : intermediateToken;
  onProgress?.("final-swaps");
  ({ steps, tokens } = await createFinalSwaps(
    steps,
    tokens,
    finalTarget,
    gasCtx,
    hasBridges,
    // The payment is the holding wallet's final transfer.
    (needsFinalTransfer && !deliversDirectly) || payment !== undefined,
    isRailgun,
    balances,
    artifacts,
    log,
    accounts,
  ));

  if (isRailgun && railgunAddress) {
    ({ steps, tokens } = createShieldStep(steps, tokens, railgunAddress, log));
  } else if (needsFinalTransfer && !deliversDirectly) {
    ({ steps, tokens } = await createFinalTransfer(steps, tokens, destinationToken, log));
  }

  // Tokens no provider could route, or that couldn't be quoted right now, were
  // skipped along the way. Say so: as a note when the rest of the plan stands,
  // as an error when nothing is left (an empty plan would otherwise render as
  // a blank screen), or when a payment falls short without them.
  const symbolsOf = (tokens: TokenAmount[]) => [...new Set(tokens.map((t) => t.symbol ?? t.token))].join(", ");
  const skippedError = (): Error | null => {
    if (artifacts.unroutable.length > 0) {
      return new Error(
        `PlanningError: No swap route is available for ${symbolsOf(artifacts.unroutable)} at the selected amount; liquidity is likely too low. ` +
          "Try a smaller amount or select other tokens.",
      );
    }
    if (artifacts.unquoted.length > 0) {
      return new Error(
        `PlanningError: Couldn't get a swap quote for ${symbolsOf(artifacts.unquoted)} right now. Try again shortly.`,
      );
    }
    return null;
  };
  /** A payment that falls short after tokens were left out is short because of them: that is said, with its retry. */
  const shortfallOrSkipped = (error: unknown): unknown =>
    error instanceof PaymentShortfallError ? (skippedError() ?? error) : error;

  // Paying in the native coin also costs the fee for sending it, except from a Safe: an account pays its fees.
  const nativeFee = async () =>
    safeMode
      ? 0n
      : (
          await estimateChainGasCosts(
            destinationToken.chainId,
            ["transfer-native"],
            gasCtx.maxFeePerGas[destinationToken.chainId],
          )
        ).totalGasCost;

  // The payment comes last, after everything is gathered; nothing after this may change its amount.
  let paymentDraft: TransactionStep | undefined;
  try {
    paymentDraft = payment
      ? await createPaymentStep(steps, tokens, destinationToken, payment, nativeFee, log)
      : undefined;
  } catch (error) {
    throw shortfallOrSkipped(error);
  }

  if (steps.length === 0) {
    const skipped = skippedError();
    if (skipped) throw skipped;
  }
  if (artifacts.unroutable.length > 0) {
    warnings?.push(
      `No swap route for ${symbolsOf(artifacts.unroutable)} at the selected amount; liquidity is likely too low.`,
    );
  }
  if (artifacts.unquoted.length > 0) {
    warnings?.push(
      `Couldn't get a swap quote for ${symbolsOf(artifacts.unquoted)} right now, so it was left out. Try again shortly.`,
    );
  }

  logRouteDecisions(artifacts.routeDecisions);

  // Tag Safe-executed steps (and compute their MultiSend batch groups) before
  // estimating so the execTransaction overhead can be layered per group.
  tagExecutionSteps(steps, accounts);

  // Attach per-step gas estimates (batched eth_simulateV1 with ladder
  // fallback), then derive gas deficits from the measured numbers.
  onProgress?.("gas-estimation");
  await attachGasEstimates(steps, gasCtx, artifacts);
  addExecutionGasOverhead(steps);

  // Paying in the native coin: what's gathered must also pay for sending it, except from a Safe.
  if (paymentDraft && payment && isAddressEqual(paymentDraft.outputToken.token, zeroAddress)) {
    const measured = safeMode ? undefined : paymentDraft.estimatedGas?.gasCostWei;
    const fee = measured ?? (await nativeFee());
    const need = payment.amount + fee;
    const have = gatheredAmount(paymentDraft, plannedResults(steps), steps);
    if (have < need) {
      const { symbol, decimals, chainId } = destinationToken;
      throw shortfallOrSkipped(new PaymentShortfallError(need - have, { symbol, decimals, chainId }));
    }
  }

  let { gaps, requirements, gasOnly } = await reconcileGasGaps(steps, balances, log, accounts);

  // A Safe gas payer with a gap first tries a separate executor: another
  // connected EOA that already has gas submits execTransaction instead of
  // bridging a refuel to the owner. One re-reconciliation under the stamped
  // payers resolves the executor↔gas circularity; residual gaps (the owner's
  // own claim/EOA steps) still refuel below.
  if (
    gaps.size > 0 &&
    (await assignSafeExecutors(steps, gaps, requirements, connectedWallets, accounts, balances, log))
  ) {
    ({ gaps, requirements, gasOnly } = await reconcileGasGaps(steps, balances, log, accounts));
  }

  // If any (chain, gas payer) can't cover its own gas, prepend a gas-topup
  // step funded preferentially from the destination wallet, falling back to
  // the richest executor balance across all supported chains. Safe steps'
  // gas payer is a real EOA (owner or stamped executor, same address
  // everywhere), so top-ups never target or draw from a Safe.
  const executorAddresses = new Set<Address>();
  executorAddresses.add(getAddress(executorFor(accounts, intermediateWallet)) as Address);
  for (const step of steps) {
    if (step.inputTokens[0]?.walletAddress) {
      executorAddresses.add(getAddress(stepGasPayer(step, accounts)) as Address);
    }
  }
  if (gaps.size > 0) onProgress?.("gas-topups");
  const gasTopUpSteps = await createGasTopUpSteps(
    gaps,
    // A payment plan never funds top-ups from coin it moves: any of it may be what reaches the payment.
    withHeld(payment ? requirements : gasOnly, held),
    intermediateWallet,
    destinationToken,
    executorAddresses,
    log,
    accounts,
  );
  if (gasTopUpSteps.length > 0) {
    await attachGasEstimates(gasTopUpSteps, gasCtx, artifacts);
    steps = [...gasTopUpSteps, ...steps];
  }

  assertAccountChainConsistency(steps, accounts);
  assertStaysInScope(steps, accounts, scope, payment?.recipient ?? destinationToken.walletAddress);

  // Validate plan constraints
  const attestationSteps = steps.filter((s) => s.type === "attestation");
  if (attestationSteps.length > 1) {
    throw new Error("PlanningError: Plans must contain at most one attestation step");
  }
  // Same rationale for the Omnibridge leg: its claims/deliveries live in a
  // single metadata bucket, and a plan bridges exactly one token flavor per
  // direction (per-wallet gnosis-bridge steps all converge on one wait, like
  // CCTP's burns converge on one attestation). Egress and ingress legs are
  // mutually exclusive within one plan, so this holds by construction.
  if (steps.filter((s) => s.type === "gnosis-wait").length > 1) {
    throw new Error("PlanningError: Plans must contain at most one gnosis-wait step");
  }

  log(
    "🔍 [DEBUG] Generated steps:",
    steps.map((s) => ({
      id: s.id,
      type: s.type,
      chainId: s.chainId,
      estimatedGas: s.estimatedGas
        ? { gasCostWei: s.estimatedGas.gasCostWei.toString(), nativeSymbol: s.estimatedGas.nativeSymbol }
        : null,
      inputTokens: s.inputTokens.map((t) => ({
        symbol: t.symbol,
        amount: t.amount.toString(),
        provenance: t.provenance,
      })),
      outputToken: s.outputToken ? { symbol: s.outputToken.symbol, amount: s.outputToken.amount?.toString() } : null,
    })),
  );

  return steps;
}
