import type { Address } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSwapQuoteWithLegs } from "./delora";
import { routeShapeDestinationGas, routeShapeGasBudget } from "./route-shape-gas";
import { getOwnQuote } from "./routing";
import {
  chooseGroupShape,
  decisionFor,
  type GasCostInOut,
  type GroupShape,
  raceTokens,
  scoreDelora,
  scoreOwn,
  type TokenRace,
} from "./swap-race";
import type { TokenAmount } from "./types";

vi.mock("./delora");
vi.mock("./routing", () => ({ getOwnQuote: vi.fn() }));

const W = "0x00000000000000000000000000000000000000aa" as Address;
const USDC = "0x00000000000000000000000000000000000000c1" as Address;
const target: Omit<TokenAmount, "amount"> = {
  token: USDC,
  chainId: 8453,
  walletAddress: W,
  symbol: "USDC",
  decimals: 6,
};
const tok = (n: number, amount = 1000n): TokenAmount => ({
  token: `0x000000000000000000000000000000000000010${n}` as Address,
  amount,
  chainId: 8453,
  walletAddress: W,
  symbol: `T${n}`,
  decimals: 18,
});
const out = (amount: bigint): TokenAmount => ({ ...target, amount });
const ownQ = (amount: bigint, gasUnits = 100n) =>
  ({ route: {}, output: out(amount), gasUnits, settler: W }) as unknown as NonNullable<TokenRace["own"]>;
const delQ = (amount: bigint, gasLimitHint = 100n) =>
  ({ output: out(amount), legs: [{ gasLimitHint }] }) as unknown as NonNullable<TokenRace["delora"]>;
const race = (n: number, own: bigint | null, delora: bigint | null): TokenRace => ({
  group: [tok(n)],
  own: own === null ? null : ownQ(own),
  delora: delora === null ? null : delQ(delora),
});
const free = () => 0n;
const perTx = (units: bigint) => units; // 1 unit = 1 output wei
const budget = (shape: GroupShape, races: TokenRace[]) => (shape === "mixed" ? 10n * BigInt(races.length) : 0n);

const base = {
  chainId: 8453,
  destinationChainId: 42161,
  bridge: "cctp" as const,
  bridgeTargetHeld: false,
  gasCostInOut: perTx,
  gasBudget: budget,
  destinationGasBudget: () => 0n,
  destinationGasCostInOut: free,
};

describe("scoring", () => {
  it("stage 1 scores both providers on the swap alone", () => {
    const r = race(1, 10_000n, 10_050n);
    expect(scoreOwn(r, perTx)).toBe(9_900n);
    expect(scoreDelora(r, perTx)).toBe(9_950n);
    expect(scoreOwn(race(1, null, 5n), perTx)).toBeNull();
    expect(scoreDelora(race(1, 5n, null), perTx)).toBeNull();
  });

  it("falls back to 500k gas per Delora leg without a hint", () => {
    const r: TokenRace = { group: [tok(1)], own: null, delora: { output: out(1_000_000n), legs: [{}, {}] } as never };
    expect(scoreDelora(r, perTx)).toBe(0n);
  });
});

describe("chooseGroupShape", () => {
  const three = (delora1: bigint) => [race(1, 1000n, delora1), race(2, 1000n, 1000n), race(3, 1000n, 1000n)];

  it("a 1-wei Delora edge does not break an atomic group", () => {
    const r = chooseGroupShape({ ...base, races: three(1001n), account: "safe" });
    expect(r.shape).toBe("atomic");
    expect(r.perToken).toEqual(["own", "own", "own"]);
  });

  it("Delora takes a token when its edge exceeds the extra transactions", () => {
    const r = chooseGroupShape({ ...base, races: three(1500n), account: "safe" });
    expect(r.shape).toBe("mixed");
    expect(r.perToken).toEqual(["delora", "own", "own"]);
  });

  it("an EOA's tie between per-token-burn and swap-then-bridge goes to per-token-burn", () => {
    expect(chooseGroupShape({ ...base, races: three(1000n), account: "eoa" }).shape).toBe("per-token-burn");
  });

  describe("EOA shape rule: per-token-burn, or swap-then-bridge for 3+ tokens with Ethereum involved", () => {
    // Realistic budgets and prices: each own route quotes 150k gas, every token is an ERC-20. The
    // rule decides the shape even where these costs alone would favour swap-then-bridge.
    const ownRaces = (n: number) =>
      Array.from(
        { length: n },
        (_, i): TokenRace => ({
          group: [tok(i + 1)],
          own: ownQ(1_000_000_000n, 150_000n),
          delora: delQ(990_000_000n, 400_000n),
        }),
      );
    /** Gas cost in USDC (6 decimals) at `gwei` with ETH at $3,000. */
    const at =
      (gwei: number): GasCostInOut =>
      (units) =>
        (units * BigInt(Math.round(gwei * 1e9)) * 3_000n) / 10n ** 12n;
    const gwei: Record<number, number> = { 1: 10, 8453: 0.01, 42161: 0.01, 10: 0.01 };
    const shapeFor = (n: number, chainId: number, destinationChainId: number) =>
      chooseGroupShape({
        races: ownRaces(n),
        account: "eoa",
        chainId,
        destinationChainId,
        bridge: "cctp",
        bridgeTargetHeld: false,
        gasCostInOut: at(gwei[chainId]),
        gasBudget: routeShapeGasBudget({ bridge: "cctp", gasCostInOut: at(gwei[chainId]), atomicAccount: false }),
        destinationGasBudget: routeShapeDestinationGas("cctp"),
        destinationGasCostInOut: at(gwei[destinationChainId]),
      }).shape;

    it("L2 to L2 burns per token, for any number of tokens", () => {
      for (const n of [2, 3, 4, 5]) {
        expect(shapeFor(n, 8453, 42161)).toBe("per-token-burn");
        expect(shapeFor(n, 42161, 10)).toBe("per-token-burn");
      }
    });

    it("an Ethereum source or destination with 3 or more tokens swaps then bridges once", () => {
      expect(shapeFor(3, 8453, 1)).toBe("swap-then-bridge");
      expect(shapeFor(3, 1, 8453)).toBe("swap-then-bridge");
      expect(shapeFor(5, 42161, 1)).toBe("swap-then-bridge");
    });

    it("an Ethereum source or destination with 2 tokens still burns per token", () => {
      expect(shapeFor(2, 8453, 1)).toBe("per-token-burn");
      expect(shapeFor(2, 1, 8453)).toBe("per-token-burn");
    });
  });

  it("per-token-burn's extra mints count as destination gas against the mixed shape", () => {
    // Delora wins token 1 by 1 at stage 1; mixed (2001 out − 20 gas) beats per-token-burn (2000 out)
    // only once its 100 units of extra mints are counted.
    const two = [race(1, 1000n, 1001n), race(2, 1000n, 1000n)];
    const mints = (shape: GroupShape, races: TokenRace[]) =>
      shape === "per-token-burn" ? 100n * BigInt(races.length - 1) : 0n;
    const choose = (destinationGasCostInOut: GasCostInOut) =>
      chooseGroupShape({ ...base, races: two, account: "eoa", destinationGasBudget: mints, destinationGasCostInOut })
        .shape;
    expect(choose(free)).toBe("per-token-burn");
    expect(choose(perTx)).toBe("mixed");
  });

  it("mixed with every token won by its own route doesn't override the EOA rule", () => {
    // Mixed would be swap-then-bridge under another name, cheaper here by the mints it skips.
    const r = chooseGroupShape({
      ...base,
      races: [race(1, 1000n, 1000n), race(2, 1000n, 1000n)],
      account: "eoa",
      destinationGasBudget: (shape) => (shape === "per-token-burn" ? 100n : 0n),
      destinationGasCostInOut: perTx,
    });
    expect(r).toEqual({ shape: "per-token-burn", perToken: ["own", "own"] });
  });

  it("safe with a non-CCTP bridge is still atomic", () => {
    expect(chooseGroupShape({ ...base, bridge: "omnibridge", races: three(1000n), account: "safe" }).shape).toBe(
      "atomic",
    );
  });

  it("smart-nonatomic behaves as an EOA", () => {
    expect(chooseGroupShape({ ...base, races: three(1000n), account: "smart-nonatomic" }).shape).toBe("per-token-burn");
  });

  it("any token without an own route forces mixed", () => {
    const r = chooseGroupShape({ ...base, races: [race(1, null, 900n), race(2, 1000n, 1000n)], account: "safe" });
    expect(r.shape).toBe("mixed");
    expect(r.perToken).toEqual(["delora", "own"]);
  });

  it("non-CCTP bridge never yields a burn shape", () => {
    for (const bridge of ["none", "omnibridge"] as const) {
      expect(chooseGroupShape({ ...base, bridge, races: three(1000n), account: "eoa" }).shape).toBe("swap-then-bridge");
    }
  });

  describe("omnibridge", () => {
    const omni = { ...base, chainId: 100, destinationChainId: 1, bridge: "omnibridge" as const };

    it("Safe without a held twin → atomic", () => {
      expect(chooseGroupShape({ ...omni, races: three(1000n), account: "safe" }).shape).toBe("atomic");
      expect(chooseGroupShape({ ...omni, races: three(1000n), account: "smart-atomic" }).shape).toBe("atomic");
    });

    it("EOA with one token → per-token-burn", () => {
      expect(chooseGroupShape({ ...omni, races: [race(1, 1000n, 1000n)], account: "eoa" }).shape).toBe(
        "per-token-burn",
      );
      expect(chooseGroupShape({ ...omni, races: [race(1, 1000n, 1000n)], account: "smart-nonatomic" }).shape).toBe(
        "per-token-burn",
      );
    });

    it("EOA with two tokens → swap-then-bridge", () => {
      const two = [race(1, 1000n, 1000n), race(2, 1000n, 1000n)];
      expect(chooseGroupShape({ ...omni, races: two, account: "eoa" }).shape).toBe("swap-then-bridge");
    });

    it("held twin → swap-then-bridge for Safe and EOA", () => {
      const held = { ...omni, bridgeTargetHeld: true };
      expect(chooseGroupShape({ ...held, races: three(1000n), account: "safe" }).shape).toBe("swap-then-bridge");
      expect(chooseGroupShape({ ...held, races: [race(1, 1000n, 1000n)], account: "eoa" }).shape).toBe(
        "swap-then-bridge",
      );
    });

    it("the mixed comparison still applies", () => {
      const r = chooseGroupShape({ ...omni, races: three(1500n), account: "safe" });
      expect(r).toEqual({ shape: "mixed", perToken: ["delora", "own", "own"] });
    });
  });

  it("throws when a token has neither provider", () => {
    expect(() =>
      chooseGroupShape({ ...base, races: [race(1, null, null)], account: "eoa", gasCostInOut: free }),
    ).toThrow();
  });
});

describe("raceTokens", () => {
  const ctx = { maxFeePerGas: 1n };
  beforeEach(() => {
    vi.mocked(getOwnQuote).mockReset();
    vi.mocked(getSwapQuoteWithLegs).mockReset();
  });

  it("sums the group amounts for the own quote and quotes both providers", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(ownQ(5n));
    vi.mocked(getSwapQuoteWithLegs).mockResolvedValue(delQ(6n) as never);
    const group = [tok(1, 10n), tok(1, 5n)];
    const [r] = await raceTokens([group], target, ctx);
    expect(vi.mocked(getOwnQuote).mock.calls[0][0].amount).toBe(15n);
    expect(r.own).not.toBeNull();
    expect(r.delora).not.toBeNull();
  });

  it("records an unroutable Delora token as delora: null", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(null);
    vi.mocked(getSwapQuoteWithLegs).mockRejectedValue(new Error("No adapters available for this request"));
    const [r] = await raceTokens([[tok(1)]], target, ctx);
    expect(r.own).toBeNull();
    expect(r.delora).toBeNull();
  });

  it("a Delora outage does not block a token with an own route", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(ownQ(5n));
    vi.mocked(getSwapQuoteWithLegs).mockRejectedValue(new Error("503 Service Unavailable"));
    const [r] = await raceTokens([[tok(1)]], target, ctx);
    expect(r.delora).toBeNull();
    expect(r.deloraError).toContain("503");
    expect(r.own).not.toBeNull();
  });

  it("a Delora outage still fails the plan for a token without an own route", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(null);
    vi.mocked(getSwapQuoteWithLegs).mockRejectedValue(new Error("503 Service Unavailable"));
    await expect(raceTokens([[tok(1)]], target, ctx)).rejects.toThrow("503");
  });

  it("returns own: null when the settler guard or chain rules out own routes (getOwnQuote null)", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(null);
    vi.mocked(getSwapQuoteWithLegs).mockResolvedValue(delQ(6n) as never);
    const [r] = await raceTokens([[tok(1)]], target, ctx);
    expect(r.own).toBeNull();
    expect(r.delora?.output.amount).toBe(6n);
  });

  it("treats a rejected own quote as no own route and records ownError", async () => {
    vi.mocked(getOwnQuote).mockRejectedValue(new Error("rpc down"));
    vi.mocked(getSwapQuoteWithLegs).mockResolvedValue(delQ(6n) as never);
    const [r] = await raceTokens([[tok(1)]], target, ctx);
    expect(r.own).toBeNull();
    expect(r.ownError).toBe("rpc down");
    expect(r.delora?.output.amount).toBe(6n);
  });

  it("applies Delora error semantics when own rejected and Delora fails", async () => {
    vi.mocked(getOwnQuote).mockRejectedValue(new Error("rpc down"));
    vi.mocked(getSwapQuoteWithLegs).mockRejectedValue(new Error("503 Service Unavailable"));
    await expect(raceTokens([[tok(1)]], target, ctx)).rejects.toThrow("503");
    vi.mocked(getSwapQuoteWithLegs).mockRejectedValue(new Error("No adapters available for this request"));
    const [r] = await raceTokens([[tok(1)]], target, ctx);
    expect(r.own).toBeNull();
    expect(r.delora).toBeNull();
    expect(r.ownError).toBe("rpc down");
  });

  it("flags a failed Settler guard as settler-unavailable, apart from a missing route", async () => {
    const unavailable = Object.assign(new Error("Settler on chain 8453 is unavailable"), {
      name: "SettlerUnavailableError",
    });
    vi.mocked(getOwnQuote).mockRejectedValue(unavailable);
    vi.mocked(getSwapQuoteWithLegs).mockResolvedValue(delQ(6n) as never);
    const [r] = await raceTokens([[tok(1)]], target, ctx);
    expect(r.own).toBeNull();
    expect(r.settlerUnavailable).toBe(true);
    expect(r.ownError).toBe("Settler on chain 8453 is unavailable");

    vi.mocked(getOwnQuote).mockRejectedValue(new Error("rpc down"));
    const [other] = await raceTokens([[tok(1)]], target, ctx);
    expect(other.settlerUnavailable).toBeUndefined();
  });

  it("throws when a group's chain differs from the target chain", async () => {
    await expect(raceTokens([[{ ...tok(1), chainId: 1 }]], target, ctx)).rejects.toThrow(/differs/);
  });
});

describe("decisionFor", () => {
  it("carries both outputs and the own-route error into the decision", () => {
    const r: TokenRace = { ...race(1, null, 6n), ownError: "rpc down" };
    expect(decisionFor(r, 8453, W, "delora", "no-own-route")).toEqual({
      chainId: 8453,
      wallet: W,
      token: tok(1).token,
      provider: "delora",
      ownOut: undefined,
      deloraOut: 6n,
      ownError: "rpc down",
      reason: "no-own-route",
    });
  });
});
