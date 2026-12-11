import { type DeloraSwapLeg, getSwapQuoteWithLegs } from "./delora";
import type { RouteDecision } from "./gas-estimation";
import { getOwnQuote, type OwnQuote } from "./routing";
import type { TokenAmount } from "./types";
import { isUnroutableTokenError } from "./unroutable";

/** Matches GAS_BUDGETS.swap; used when a Delora leg carries no gas hint. */
const DELORA_FALLBACK_LEG_GAS = 500_000n;

export interface TokenRace {
  /** Same token, chain and wallet; the group's amounts are summed for quoting. */
  group: TokenAmount[];
  own: OwnQuote | null;
  delora: { output: TokenAmount; legs: DeloraSwapLeg[] } | null;
  /** Non-unroutable Delora failure tolerated because `own` exists. */
  deloraError?: string;
  /** getOwnQuote failure (RPC etc.) treated as "no own route". */
  ownError?: string;
  /** The own quote failed because the Settler guard did (`SettlerUnavailableError`). */
  settlerUnavailable?: true;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type GasCostInOut = (gasUnits: bigint) => bigint;

/** Quotes every group with both providers concurrently. */
export async function raceTokens(
  groups: TokenAmount[][],
  target: Omit<TokenAmount, "amount">,
  ctx: { maxFeePerGas: bigint },
): Promise<TokenRace[]> {
  for (const group of groups) {
    if (group[0].chainId !== target.chainId) {
      throw new Error(`Race group chain ${group[0].chainId} differs from target chain ${target.chainId}`);
    }
  }
  return Promise.all(
    groups.map(async (group): Promise<TokenRace> => {
      const first = group[0];
      const total = group.reduce((sum, t) => sum + t.amount, 0n);
      const [ownResult, deloraResult] = await Promise.allSettled([
        getOwnQuote({ ...first, amount: total }, target, ctx),
        getSwapQuoteWithLegs(group, target),
      ]);
      const own = ownResult.status === "fulfilled" ? ownResult.value : null;
      const ownError = ownResult.status === "rejected" ? errorText(ownResult.reason) : undefined;
      const settlerUnavailable =
        ownResult.status === "rejected" &&
        (ownResult.reason as { name?: unknown } | null)?.name === "SettlerUnavailableError";
      const withOwnError = (r: TokenRace): TokenRace => ({
        ...r,
        ...(ownError ? { ownError } : {}),
        ...(settlerUnavailable ? { settlerUnavailable: true as const } : {}),
      });

      if (deloraResult.status === "fulfilled") return withOwnError({ group, own, delora: deloraResult.value });
      const error = deloraResult.reason;
      if (isUnroutableTokenError(error)) return withOwnError({ group, own, delora: null });
      if (!own) throw error;
      return { group, own, delora: null, deloraError: errorText(error) };
    }),
  );
}

export function scoreOwn(r: TokenRace, gasCostInOut: GasCostInOut): bigint | null {
  if (!r.own) return null;
  return r.own.output.amount - gasCostInOut(r.own.gasUnits);
}

export function deloraGasUnits(r: TokenRace): bigint {
  return (r.delora?.legs ?? []).reduce((sum, l) => sum + (l.gasLimitHint ?? DELORA_FALLBACK_LEG_GAS), 0n);
}

export function scoreDelora(r: TokenRace, gasCostInOut: GasCostInOut): bigint | null {
  if (!r.delora) return null;
  return r.delora.output.amount - gasCostInOut(deloraGasUnits(r));
}

/** Stage-1 winner for one token: higher score wins, ties go to own. */
export function stageOneWinner(r: TokenRace, gasCostInOut: GasCostInOut): "own" | "delora" {
  const o = scoreOwn(r, gasCostInOut);
  const d = scoreDelora(r, gasCostInOut);
  if (o === null && d === null) throw new Error("Token has no route from either provider");
  if (o === null) return "delora";
  if (d === null) return "own";
  return d > o ? "delora" : "own";
}

export type GroupShape = "atomic" | "per-token-burn" | "swap-then-bridge" | "mixed";

/**
 * Picks a (chain, wallet) group's shape and every token's provider by total
 * output after gas. An all-own group takes its account's own shape: atomic on
 * a Safe or atomic smart wallet; otherwise, on a CCTP leg, per-token-burn,
 * except swap-then-bridge when Ethereum is the source or destination and the
 * group has 3+ tokens. On an Omnibridge leg every wallet sends one message:
 * per-token-burn (one route relaying) only for a single token, and
 * swap-then-bridge for any account when the wallet already holds the bridge
 * target (`bridgeTargetHeld`), which needs its own relay. The mixed shape (stage-1 winners) replaces it only when
 * it gives some token to Delora and scores strictly higher, where
 * per-token-burn's extra CCTP mints count as destination gas priced by
 * `destinationGasCostInOut`.
 */
export function chooseGroupShape(input: {
  races: TokenRace[];
  account: "eoa" | "safe" | "smart-atomic" | "smart-nonatomic";
  chainId: number;
  destinationChainId: number;
  bridge: "cctp" | "none" | "omnibridge";
  /**
   * The wallet already holds the bridge target. On an Omnibridge leg that holding needs its own
   * `gnosis-bridge` message, so relaying inside a route would send a second one.
   */
  bridgeTargetHeld: boolean;
  /** Source-chain gas units valued in the output token. */
  gasCostInOut: GasCostInOut;
  /** Source-chain gas units a shape costs for these races. */
  gasBudget: (shape: GroupShape, races: TokenRace[]) => bigint;
  /** Destination-chain gas units a shape costs beyond the single CCTP mint every bridging shape pays. */
  destinationGasBudget: (shape: GroupShape, races: TokenRace[]) => bigint;
  /** Destination-chain gas units valued in the output token (the destination's gas price). */
  destinationGasCostInOut: GasCostInOut;
}): { shape: GroupShape; perToken: ("own" | "delora")[] } {
  const {
    races,
    account,
    chainId,
    destinationChainId,
    bridge,
    bridgeTargetHeld,
    gasCostInOut,
    gasBudget,
    destinationGasBudget,
    destinationGasCostInOut,
  } = input;
  const perTokenMixed = races.map((r) => stageOneWinner(r, gasCostInOut));
  const mixed = { shape: "mixed" as const, perToken: perTokenMixed };

  if (!races.every((r) => r.own)) return mixed;

  const allOwn = races.map(() => "own" as const);
  const sumOut = (providers: ("own" | "delora")[]) =>
    races.reduce((s, r, i) => s + ((providers[i] === "own" ? r.own : r.delora)?.output.amount ?? 0n), 0n);
  const score = (shape: GroupShape, providers: ("own" | "delora")[]) =>
    sumOut(providers) -
    gasCostInOut(gasBudget(shape, races)) -
    destinationGasCostInOut(destinationGasBudget(shape, races));

  let ownShape: GroupShape;
  if (bridge === "omnibridge" && bridgeTargetHeld) ownShape = "swap-then-bridge";
  else if (account === "safe" || account === "smart-atomic") ownShape = "atomic";
  else if (bridge === "omnibridge") ownShape = races.length === 1 ? "per-token-burn" : "swap-then-bridge";
  else if (bridge !== "cctp") ownShape = "swap-then-bridge";
  else if ((chainId === 1 || destinationChainId === 1) && races.length >= 3) ownShape = "swap-then-bridge";
  else ownShape = "per-token-burn";

  // With every stage-1 winner own, mixed is the all-own swaps plus one bridge step: swap-then-bridge
  // under another name, which must not override the account's shape.
  if (perTokenMixed.every((p) => p === "own")) return { shape: ownShape, perToken: allOwn };
  return score("mixed", perTokenMixed) > score(ownShape, allOwn) ? mixed : { shape: ownShape, perToken: allOwn };
}

/** Builds the planning-log entry for one raced token. */
export function decisionFor(
  race: TokenRace,
  chainId: number,
  wallet: RouteDecision["wallet"],
  chosen: RouteDecision["provider"],
  reason: RouteDecision["reason"],
): RouteDecision {
  return {
    chainId,
    wallet,
    token: race.group[0].token,
    provider: chosen,
    ownOut: race.own?.output.amount,
    deloraOut: race.delora?.output.amount,
    ...(race.ownError ? { ownError: race.ownError } : {}),
    reason,
  };
}
