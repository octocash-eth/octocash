// @vitest-environment node
import { zeroAddress } from "viem";
import { gnosis, mainnet } from "viem/chains";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { USDC } from "~/data/token-contracts";
import { fetchFastFees } from "./gas-estimation";
import {
  covers,
  feeReserve,
  maxPayment,
  needs,
  type PickerTarget,
  type PickerToken,
  pickTokens,
  room,
  toPickerTokens,
} from "./payment-picker";
import type { TokenAmount } from "./types";

vi.mock("./gas-estimation", async () => {
  const actual = await vi.importActual<typeof import("./gas-estimation")>("./gas-estimation");
  return { ...actual, fetchFastFees: vi.fn() };
});

const BASE = 8453;
const POLYGON = 137;
const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const USDT_ADDR = "0x00000000000000000000000000000000000000b1" as const;
const OTHER_ADDR = "0x00000000000000000000000000000000000000c1" as const;

const tok = (id: string, raw: bigint, usd: number, rank: number, decimals = 6, spendable = raw): PickerToken => {
  const price = usd / (Number(raw) / 10 ** decimals);
  return { id, raw, spendable, decimals, price, usd, rank };
};
const target = (raw: bigint): PickerTarget => ({ raw, decimals: 6, price: 1 });

const usdcB = tok("usdcB", 1250_420000n, 1250.42, 0);
const usdcP = tok("usdcP", 318_070000n, 318.07, 1);
const usdt = tok("usdt", 640_000000n, 640, 2);
const eth = tok("eth", 842_100000000000000n, 0.8421 * 3412.5, 4, 18);
const all = [usdcB, usdcP, usdt, eth];
const none = new Map<string, bigint>();

describe("pickTokens", () => {
  test("2,000 USDC uses USDC first, then 439.005801 USDT", () => {
    const { amounts, missing } = pickTokens(all, target(2000_000000n));
    expect([...amounts]).toEqual([
      ["usdcB", 1250_420000n],
      ["usdcP", 318_070000n],
      ["usdt", 439_005801n],
    ]);
    expect(missing).toBe(0n);
  });

  test("money already in place needs no margin", () => {
    const { amounts, missing } = pickTokens(all, target(100_000000n));
    expect([...amounts]).toEqual([["usdcB", 100_000000n]]);
    expect(missing).toBe(0n);
  });

  test("lowering one fills from the others, then adds the next", () => {
    const { amounts, missing } = pickTokens(all, target(2000_000000n), new Map([["usdcB", 1000_000000n]]));
    expect(amounts.get("usdcB")).toBe(1000_000000n);
    expect(amounts.get("usdcP")).toBe(318_070000n);
    expect(amounts.get("usdt")).toBe(640_000000n);
    expect(amounts.has("eth")).toBe(true);
    expect(missing).toBe(0n);
  });

  test("raising one lowers the most expensive unlocked one", () => {
    const { amounts, missing } = pickTokens(all, target(2000_000000n), new Map([["usdt", 640_000000n]]));
    expect(amounts.get("usdt")).toBe(640_000000n);
    expect(amounts.get("usdcP")).toBe(117_075801n);
    expect(amounts.get("usdcB")).toBe(1250_420000n);
    expect(amounts.has("eth")).toBe(false);
    expect(missing).toBe(0n);
  });

  test("a lock at zero removes the token", () => {
    const { amounts, missing } = pickTokens(all, target(2000_000000n), new Map([["usdt", 0n]]));
    expect(amounts.has("usdt")).toBe(false);
    expect(amounts.has("eth")).toBe(true);
    expect(missing).toBe(0n);
  });

  test("six $10 tokens can't cover $500, so ETH is used", () => {
    const small = Array.from({ length: 6 }, (_, i) => tok(`s${i}`, 10_000000n, 10, 3));
    const { amounts, missing } = pickTokens([...small, eth], target(500_000000n));
    expect([...amounts.keys()]).toEqual(["eth"]);
    expect(missing).toBe(0n);
  });

  test("the largest-first pass wins when it misses less", () => {
    const small = Array.from({ length: 6 }, (_, i) => tok(`s${i}`, 10_000000n, 10, 3));
    const { amounts, missing } = pickTokens([...small, eth], target(500_000000n));
    expect(amounts.has("eth")).toBe(true);
    expect(missing).toBe(0n);
  });

  test("the by-rank pass wins when it misses less", () => {
    const fives = Array.from({ length: 5 }, (_, i) => tok(`f${i}`, 100_000000n, 100, 3));
    const same = tok("same", 100_000000n, 100, 0);
    const { amounts, missing } = pickTokens([...fives, same], target(600_000000n));
    expect(amounts.get("same")).toBe(100_000000n);
    expect(amounts.size).toBe(5);
    expect(missing).toBe(103_960400n);
  });

  test("a negative lock counts as zero", () => {
    const { amounts, missing } = pickTokens(all, target(100_000000n), new Map([["usdt", -50_000000n]]));
    expect([...amounts]).toEqual([["usdcB", 100_000000n]]);
    expect(missing).toBe(0n);
  });

  test("auto-pick leaves the fee reserve, a lock may use it", () => {
    const reserved = { ...eth, spendable: eth.raw - 100_000000000000000n };
    const want = target(2900_000000n);
    const auto = pickTokens([reserved], want);
    expect(reserved.spendable).toBeGreaterThan(0n);
    expect(auto.amounts.get("eth")).toBe(reserved.spendable);
    const locked = pickTokens([reserved], want, new Map([["eth", eth.raw]]));
    expect(locked.amounts.get("eth")).toBe(eth.raw);
  });

  test("an unknown reserve keeps the native coin out of the automatic pick", () => {
    const [native] = toPickerTokens(
      [token({ token: zeroAddress, chainId: 1, symbol: "ETH", decimals: 18, amount: 10n ** 18n })],
      { token: USDC[BASE], chainId: BASE },
      () => 3000,
      () => undefined,
    );
    expect(native.spendable).toBe(0n);
    expect(pickTokens([native], target(100_000000n)).amounts.size).toBe(0);
  });

  test("room stops where the payment is covered", () => {
    const want = target(2000_000000n);
    const locks = new Map([["usdcB", 1000_000000n]]);
    const r = room(usdt, all, want, locks);
    const withLock = pickTokens(all, want, new Map([...locks, ["usdt", r]]));
    expect(withLock.missing).toBe(0n);
    expect(r <= usdt.raw).toBe(true);
    const less = pickTokens(all, want, new Map([...locks, ["usdt", r - 1n], ["usdcP", 0n], ["eth", 0n]]));
    expect(less.missing > 0n).toBe(true);
  });

  test("maxPayment is what pickTokens can just cover without a cap", () => {
    const many = [...all, ...Array.from({ length: 6 }, (_, i) => tok(`s${i}`, 10_000000n, 10, 3))];
    const max = maxPayment(many, target(1n));
    expect(pickTokens(many, target(max), none, Infinity).missing).toBe(0n);
    expect(pickTokens(many, target(max + 1n), none, Infinity).missing > 0n).toBe(true);
  });
});

describe("covers and needs", () => {
  const rand = (() => {
    let seed = 12345;
    return () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
  })();
  const DECIMALS = [0, 6, 8, 18];
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

  test("covering what `needs` returns always covers the target", () => {
    for (let i = 0; i < 2000; i++) {
      const dd = pick(DECIMALS);
      const dt = pick(DECIMALS);
      const d: PickerTarget = { raw: 1n, decimals: dd, price: 10 ** (rand() * 8 - 3) };
      const rank = Math.floor(rand() * 5);
      const t: PickerToken = {
        ...tok("x", 10n ** 40n, 1, rank, dt),
        decimals: rank === 0 ? dd : dt,
        price: rank === 0 ? d.price : d.price * 10 ** (rand() * 12 - 6),
      };
      const want = BigInt(Math.floor(1 + rand() * 1e9)) * 10n ** BigInt(Math.max(0, dd - 9));
      const n = needs(t, want, d);
      expect(covers(t, n, d) >= want).toBe(true);
      if (n > t.raw) continue; // unpriced: asks for more than exists
      // the true value, from the prices, must reach the target (with the 1% margin off rank 0)
      const paid = (Number(n) / 10 ** t.decimals) * t.price;
      const wanted = (Number(want) / 10 ** dd) * d.price;
      expect(paid).toBeGreaterThanOrEqual(wanted * (rank === 0 ? 1 : 1.01) * (1 - 1e-9));
    }
  });

  const wbtc: PickerTarget = { raw: 1_00000000n, decimals: 8, price: 60000 };
  const cheap = (ratio: number): PickerToken => ({
    id: "cheap",
    raw: 10n ** 40n,
    spendable: 10n ** 40n,
    decimals: 18,
    price: wbtc.price * ratio,
    usd: 1,
    rank: 3,
  });

  test("a token with a tiny price ratio is never counted", () => {
    const t = cheap(1.5e-12);
    expect(covers(t, 10n ** 30n, wbtc)).toBe(0n);
    const { amounts, missing } = pickTokens([t], wbtc);
    expect(amounts.size).toBe(0);
    expect(missing).toBe(wbtc.raw);
    expect(room(t, [t], wbtc, none)).toBe(0n);
  });

  test("just above the limit, the amount asked for is worth the target", () => {
    const t = cheap(1.5e-6);
    const n = needs(t, wbtc.raw, wbtc);
    const paid = (Number(n) / 1e18) * t.price;
    expect(paid).toBeGreaterThanOrEqual(60000 * 1.01 * (1 - 1e-9));
    expect(pickTokens([t], wbtc).missing).toBe(0n);
  });
});

const token = (
  o: Partial<TokenAmount> & Pick<TokenAmount, "token" | "chainId" | "symbol" | "decimals" | "amount">,
): TokenAmount => ({
  walletAddress: WALLET,
  ...o,
});

describe("toPickerTokens", () => {
  test("unpriced tokens are left out; Ethereum ranks after ETH on Base", () => {
    const tokens = [
      token({ token: USDC[BASE], chainId: BASE, symbol: "USDC", decimals: 6, amount: 5_000000n }),
      token({ token: USDC[POLYGON], chainId: POLYGON, symbol: "USDC", decimals: 6, amount: 5_000000n }),
      token({ token: USDT_ADDR, chainId: POLYGON, symbol: "USDT", decimals: 6, amount: 5_000000n }),
      token({ token: OTHER_ADDR, chainId: POLYGON, symbol: "FOO", decimals: 18, amount: 10n ** 18n }),
      token({ token: zeroAddress, chainId: BASE, symbol: "ETH", decimals: 18, amount: 10n ** 18n }),
      token({ token: zeroAddress, chainId: mainnet.id, symbol: "ETH", decimals: 18, amount: 10n ** 18n }),
      token({ token: OTHER_ADDR, chainId: gnosis.id, symbol: "BAR", decimals: 18, amount: 10n ** 18n }),
      token({ token: OTHER_ADDR, chainId: BASE, symbol: "NOPRICE", decimals: 18, amount: 10n ** 18n }),
    ];
    const usdOf = (t: TokenAmount) => (t.symbol === "NOPRICE" ? undefined : t.symbol === "ETH" ? 3000 : 5);
    const reserve = 10n ** 17n;
    const out = toPickerTokens(tokens, { token: USDC[BASE], chainId: BASE }, usdOf, () => reserve);
    expect(out).toHaveLength(7);
    expect(out[0].price).toBeCloseTo(1, 9);
    expect(out[4].price).toBeCloseTo(3000, 6);
    expect(out[4].spendable).toBe(10n ** 18n - reserve);
    expect(out[0].spendable).toBe(5_000000n);
    expect(out[5].spendable).toBe(10n ** 18n - reserve);
    expect(out.map((p) => p.rank)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

describe("native on Gnosis", () => {
  test("xDAI ranks as a native coin, ahead of USD-like tokens", () => {
    const out = toPickerTokens(
      [
        token({ token: zeroAddress, chainId: gnosis.id, symbol: "xDAI", decimals: 18, amount: 10n ** 18n }),
        token({ token: USDT_ADDR, chainId: gnosis.id, symbol: "USDT", decimals: 6, amount: 5_000000n }),
      ],
      { token: USDC[gnosis.id], chainId: gnosis.id },
      () => 5,
      () => 0n,
    );
    expect(out.map((p) => p.rank)).toEqual([4, 2]);
  });
});

describe("feeReserve", () => {
  const fees = (maxFeePerGas: bigint) =>
    vi.mocked(fetchFastFees).mockResolvedValue({ maxFeePerGas, maxPriorityFeePerGas: 1n, minViableFeePerGas: 1n });
  beforeEach(() => vi.mocked(fetchFastFees).mockReset());

  test("feeReserve doubles when the network fee doubles", async () => {
    fees(10_000_000_000n);
    const a = await feeReserve(BASE);
    fees(20_000_000_000n);
    const b = await feeReserve(BASE);
    // erc20-approval 65k + swap 500k + cctp-approval 65k + cctp-burn 200k + transfer-erc20 65k, +30%
    expect(a).toBe(((65_000n + 500_000n + 65_000n + 200_000n + 65_000n) * 10_000_000_000n * 130n) / 100n);
    expect(b).toBe(a * 2n);
  });

  test("Gnosis uses the omnibridge relay instead of the cctp operations", async () => {
    fees(10_000_000_000n);
    const g = await feeReserve(gnosis.id);
    // erc20-approval 65k + swap 500k + omnibridge-relay 350k + transfer-erc20 65k, +30%
    expect(g).toBe(((65_000n + 500_000n + 350_000n + 65_000n) * 10_000_000_000n * 130n) / 100n);
  });
});
