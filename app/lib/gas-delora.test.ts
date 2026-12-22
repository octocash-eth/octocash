// @vitest-environment node
import { beforeEach, expect, test, vi } from "vitest";

vi.mock("./api/delora", () => ({ fetchDeloraPrices: vi.fn() }));
vi.mock("./delora", () => ({ fetchSwapQuote: vi.fn() }));

import { fetchDeloraPrices } from "./api/delora";
import { fetchSwapQuote } from "./delora";
import { getDeloraRefuelQuote } from "./gas-delora";

const from = "0x1111111111111111111111111111111111111111";
const to = "0x2222222222222222222222222222222222222222";
const ZERO = "0x0000000000000000000000000000000000000000";
const POL = 10n ** 18n;
const CAP = 10n ** 16n;
/** 1 ETH is 10,000 POL. */
const RATE = 10_000n;
const FEE = 10n ** 13n;
const asked = () => vi.mocked(fetchSwapQuote).mock.calls.map(([input]) => input.amount);
const request = (target = POL, cap = CAP) => getDeloraRefuelQuote(8453, 137, target, from, to, cap);

/** A route with a fixed fee, that refuses less than `min`. */
function route({ fee = FEE, min = 0n, value }: { fee?: bigint; min?: bigint; value?: bigint } = {}) {
  vi.mocked(fetchSwapQuote).mockImplementation(async ({ amount }) => {
    if (amount < min) throw new Error("Request failed (422): NO_AVAILABLE_QUOTES: No adapters available");
    const out = amount > fee ? (amount - fee) * RATE : 0n;
    return {
      fetchedAt: 0,
      quote: {
        inputAmount: String(amount),
        outputAmount: String((out * 201n) / 200n),
        minOutputAmount: String(out),
        adapter: "RELAY",
        calldata: { to, data: "0x1234", value: `0x${(value ?? amount).toString(16)}` },
      },
    };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchDeloraPrices).mockResolvedValue(
    new Map([
      [`8453:${ZERO}`, 2000],
      [`137:${ZERO}`, 0.2],
    ]),
  );
});

test("adds only the fixed fee to the bare value, not a multiple of it", async () => {
  route();
  const quote = await request();
  // 1.02 POL is 0.000102 ETH; then the 0.00001 ETH that the first quote fell short.
  expect(asked()).toEqual([102_000_000_000_000n, 112_000_000_000_000n]);
  expect(quote).toMatchObject({
    provider: "delora",
    depositWei: 112_000_000_000_000n,
    minDeliveredWei: POL,
    minimumApplied: false,
    tx: { to, data: "0x1234", value: 112_000_000_000_000n },
  });
  expect(quote.expiresAtMs).toBeGreaterThan(Date.now());
});

test("never deposits more than the cap, and takes less than it aimed for when that still covers the target", async () => {
  route();
  expect((await request(POL, 110_000_000_000_000n)).depositWei).toBe(110_000_000_000_000n);
  await expect(request(POL, 109_999_999_999_999n)).rejects.toThrow(/deposit cap/);
  expect(asked().every((amount) => amount <= 110_000_000_000_000n)).toBe(true);
});

test("doubles a deposit that is too small for any route, and says so", async () => {
  route({ fee: 0n, min: 2_000_000_000_000n });
  const quote = await request(POL / 100n);
  expect(asked()).toEqual([1_020_000_000_000n, 2_040_000_000_000n]);
  expect(quote.minimumApplied).toBe(true);
});

test("stops at once when Delora fails, and after five quotes when there is no route", async () => {
  vi.mocked(fetchSwapQuote).mockRejectedValue(new Error("Request failed (429): RATE_LIMIT"));
  await expect(request()).rejects.toThrow(/429/);
  expect(fetchSwapQuote).toHaveBeenCalledTimes(1);

  vi.mocked(fetchSwapQuote).mockClear();
  route({ min: CAP });
  await expect(request()).rejects.toThrow(/DeloraRefuelError/);
  expect(fetchSwapQuote).toHaveBeenCalledTimes(5);
});

test("refuses a transaction that costs more than the cap, or a chain without a price", async () => {
  route({ value: CAP + 1n });
  await expect(request()).rejects.toThrow(/Invalid deposit quote/);
  vi.mocked(fetchDeloraPrices).mockResolvedValue(new Map([[`8453:${ZERO}`, 2000]]));
  await expect(request()).rejects.toThrow(/Missing price/);
});
